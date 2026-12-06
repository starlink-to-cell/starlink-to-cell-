
require("dotenv").config();

const express = require("express");
const helmet = require("helmet");
const { Pool } = require("pg");
const TelegramBot = require("node-telegram-bot-api");
const rateLimit = require("express-rate-limit");
const multer = require("multer");
const path = require("path");
const crypto = require("crypto");

const app = express();
const PORT = process.env.PORT || 3000;
const ADMIN_ID = process.env.TELEGRAM_ADMIN_ID;

app.use(helmet());
app.use(express.json({ limit: "1mb" }));

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.PGSSL === "true"
    ? { rejectUnauthorized: false }
    : undefined
});

app.use("/api/", rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 100
}));

app.use(express.static(path.join(__dirname, "public")));

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const allowed = [
      "image/jpeg",
      "image/png",
      "application/pdf"
    ];

    if (!allowed.includes(file.mimetype)) {
      return cb(new Error("Only JPG, PNG and PDF files are accepted."));
    }

    cb(null, true);
  }
});

const bot = process.env.TELEGRAM_BOT_TOKEN
  ? new TelegramBot(process.env.TELEGRAM_BOT_TOKEN, { polling: true })
  : null;

// --------------------------------------------------
// DATABASE
// --------------------------------------------------

async function setupDatabase() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS plans (
      id SERIAL PRIMARY KEY,
      name VARCHAR(100) NOT NULL,
      data_amount VARCHAR(50) NOT NULL,
      validity VARCHAR(50) NOT NULL,
      price NUMERIC(12,2) NOT NULL DEFAULT 0,
      currency VARCHAR(10) NOT NULL DEFAULT 'USD',
      description TEXT,
      active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS settings (
      key VARCHAR(100) PRIMARY KEY,
      value JSONB NOT NULL
    );

    CREATE TABLE IF NOT EXISTS orders (
      id UUID PRIMARY KEY,
      customer_phone VARCHAR(30) NOT NULL,
      customer_reference VARCHAR(4) NOT NULL,
      plan_id INTEGER REFERENCES plans(id),
      plan_snapshot JSONB NOT NULL,
      payment_snapshot JSONB,
      amount NUMERIC(12,2) NOT NULL,
      currency VARCHAR(10) NOT NULL,
      status VARCHAR(40) NOT NULL DEFAULT 'pending',
      receipt_path TEXT,
      receipt_data BYTEA,
      receipt_mime VARCHAR(100),
      receipt_name VARCHAR(255),
      receipt_uploaded_at TIMESTAMPTZ,
      activation_confirmed BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );

    ALTER TABLE orders
      ADD COLUMN IF NOT EXISTS receipt_data BYTEA,
      ADD COLUMN IF NOT EXISTS receipt_mime VARCHAR(100),
      ADD COLUMN IF NOT EXISTS receipt_name VARCHAR(255),
      ADD COLUMN IF NOT EXISTS receipt_uploaded_at TIMESTAMPTZ;

    CREATE INDEX IF NOT EXISTS orders_status_idx ON orders(status);
    CREATE INDEX IF NOT EXISTS orders_created_idx ON orders(created_at);
  `);

  const defaultPlans = [
    ["5GB", "5GB", "2 days", 0, "USD"],
    ["15GB", "15GB", "7 days", 0.99, "USD"],
    ["35GB", "35GB", "14 days", 1.99, "USD"],
    ["50GB", "50GB", "21 days", 2.99, "USD"],
    ["Monthly Unlimited", "Unlimited", "30 days", 3.99, "USD"]
  ];

  for (const plan of defaultPlans) {
    await pool.query(
      `INSERT INTO plans (name, data_amount, validity, price, currency)
       SELECT $1, $2, $3, $4, $5
       WHERE NOT EXISTS (SELECT 1 FROM plans WHERE name = $1)`,
      plan
    );
  }

  await pool.query(
    `INSERT INTO settings (key, value)
     VALUES ('payment', '{"amount_override":null,"currency":null,"instructions":""}')
     ON CONFLICT (key) DO NOTHING`
  );

  console.log("Database is ready.");
}

async function getPaymentSettings() {
  const result = await pool.query(
    "SELECT value FROM settings WHERE key = 'payment'"
  );

  return result.rows[0]?.value || {};
}

async function savePaymentSettings(settings) {
  await pool.query(
    `INSERT INTO settings (key, value)
     VALUES ('payment', $1::jsonb)
     ON CONFLICT (key)
     DO UPDATE SET value = EXCLUDED.value`,
    [JSON.stringify(settings)]
  );
}

function isAdmin(msg) {
  return Boolean(
    ADMIN_ID &&
    msg.chat?.type === "private" &&
    String(msg.from?.id) === String(ADMIN_ID)
  );
}

async function notifyAdmin(message, options = {}) {
  if (!bot || !ADMIN_ID) return;

  try {
    await bot.sendMessage(ADMIN_ID, message, options);
  } catch (error) {
    console.error("Telegram notification failed:", error.message);
  }
}

// --------------------------------------------------
// CUSTOMER API
// --------------------------------------------------

// Public list of active plans
app.get("/api/plans", async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, name, data_amount, validity, price, currency, description
       FROM plans
       WHERE active = TRUE
       ORDER BY id`
    );

    res.json(result.rows);
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Unable to load plans." });
  }
});

// Create a customer order
app.post("/api/orders", async (req, res) => {
  try {
    const { phone, reference, planId } = req.body;

    if (
      typeof phone !== "string" ||
      !/^\+?[0-9\s()-]{7,20}$/.test(phone.trim())
    ) {
      return res.status(400).json({ error: "Enter a valid mobile number." });
    }

    if (
      typeof reference !== "string" ||
      !/^[0-9]{4}$/.test(reference)
    ) {
      return res.status(400).json({
        error: "Enter exactly four digits for your customer reference."
      });
    }

    const planResult = await pool.query(
      "SELECT * FROM plans WHERE id = $1 AND active = TRUE",
      [planId]
    );

    if (!planResult.rows.length) {
      return res.status(404).json({ error: "This plan is unavailable." });
    }

    const plan = planResult.rows[0];
    const payment = await getPaymentSettings();

    if (!payment.ecocash_number || !payment.account_name) {
      return res.status(503).json({
        error: "Payment details are not configured yet. Please try again later."
      });
    }

    // Admin may set a global amount, or use the selected plan's price.
    const amount = payment.amount_override !== null &&
      payment.amount_override !== undefined
      ? Number(payment.amount_override)
      : Number(plan.price);

    const currency = payment.currency || plan.currency;

    const paymentSnapshot = {
      method: "EcoCash",
      ecocash_number: payment.ecocash_number,
      account_name: payment.account_name,
      amount,
      currency,
      support_contact: payment.support_contact || "",
      instructions: payment.instructions || ""
    };

    const planSnapshot = {
      id: plan.id,
      name: plan.name,
      data_amount: plan.data_amount,
      validity: plan.validity,
      price: Number(plan.price),
      currency: plan.currency
    };

    const orderId = crypto.randomUUID();

    await pool.query(
      `INSERT INTO orders
       (id, customer_phone, customer_reference, plan_id,
        plan_snapshot, payment_snapshot, amount, currency, status)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8, 'payment_ready')`,
      [
        orderId,
        phone.trim(),
        reference,
        plan.id,
        JSON.stringify(planSnapshot),
        JSON.stringify(paymentSnapshot),
        amount,
        currency
      ]
    );

    await notifyAdmin(
      `NEW CUSTOMER ORDER\n\n` +
      `Order: ${orderId}\n` +
      `Phone: ${phone.trim()}\n` +
      `Customer reference: ${reference}\n` +
      `Plan: ${plan.name}\n` +
      `Validity: ${plan.validity}\n` +
      `Amount: ${currency} ${amount.toFixed(2)}\n` +
      `Status: Awaiting payment screenshot`
    );

    res.status(201).json({
      id: orderId,
      status: "payment_ready",
      payment_snapshot: paymentSnapshot
    });

  } catch (error) {
    console.error("Order creation error:", error);
    res.status(500).json({ error: "Unable to create your order." });
  }
});

// Customer checks their order using its unguessable UUID.
app.get("/api/orders/:id", async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, status, payment_snapshot
       FROM orders WHERE id = $1`,
      [req.params.id]
    );

    if (!result.rows.length) {
      return res.status(404).json({ error: "Order not found." });
    }

    res.json(result.rows[0]);
  } catch (error) {
    console.error(error);
    res.status(400).json({ error: "Invalid order request." });
  }
});

// Customer uploads payment screenshot
app.post(
  "/api/orders/:id/screenshot",
  upload.single("receipt"),
  async (req, res) => {
    try {
      if (!req.file) {
        return res.status(400).json({ error: "Please select a valid screenshot." });
      }

      const result = await pool.query(
        `UPDATE orders
         SET receipt_data = $1,
             receipt_mime = $2,
             receipt_name = $3,
             receipt_uploaded_at = NOW(),
             status = 'payment_submitted',
             updated_at = NOW()
         WHERE id = $4 AND status = 'payment_ready'
         RETURNING id, customer_phone, customer_reference,
                   plan_snapshot, amount, currency`,
        [
          req.file.buffer,
          req.file.mimetype,
          req.file.originalname,
          req.params.id
        ]
      );

      if (!result.rows.length) {
        return res.status(409).json({
          error: "This order cannot accept another screenshot."
        });
      }

      const order = result.rows[0];

      await notifyAdmin(
        `PAYMENT SCREENSHOT RECEIVED\n\n` +
        `Order: ${order.id}\n` +
        `Phone: ${order.customer_phone}\n` +
        `Plan: ${order.plan_snapshot.name}\n` +
        `Amount: ${order.currency} ${Number(order.amount).toFixed(2)}\n\n` +
        `Please inspect the attached payment receipt.`,
        {
          reply_markup: {
            inline_keyboard: [[
              { text: "Approve payment", callback_data: `approve:${order.id}` },
              { text: "Reject payment", callback_data: `reject:${order.id}` }
            ]]
          }
        }
      );

      // Send the actual uploaded receipt to the private admin chat.
      if (bot && ADMIN_ID) {
        try {
          await bot.sendDocument(
            ADMIN_ID,
            req.file.buffer,
            {
              caption: `Receipt for order ${order.id}`,
              filename: req.file.originalname
            },
            {
              filename: req.file.originalname,
              contentType: req.file.mimetype
            }
          );
        } catch (error) {
          console.error("Could not send receipt to Telegram:", error.message);
        }
      }

      res.json({ success: true, status: "payment_submitted" });

    } catch (error) {
      console.error("Screenshot upload error:", error);
      res.status(500).json({ error: "Unable to upload screenshot." });
    }
  }
);

// --------------------------------------------------
// TELEGRAM ADMIN BOT
// --------------------------------------------------

if (bot) {
  bot.on("polling_error", error => {
    console.error("Telegram polling error:", error.message);
  });

  bot.onText(/^\/start$/, async msg => {
    if (!isAdmin(msg)) {
      return bot.sendMessage(msg.chat.id, "Access denied.");
    }

    bot.sendMessage(
      msg.chat.id,
      `STARLINK TO CELL ADMIN PANEL\n\n` +
      `/pending - View pending orders\n` +
      `/plans - View plans\n` +
      `/payment - View EcoCash settings\n` +
      `/setnumber NUMBER - Change EcoCash number\n` +
      `/setname NAME - Change account name\n` +
      `/setamount AMOUNT - Set global payment amount\n` +
      `/setamount off - Use each plan's price\n` +
      `/setcurrency USD - Change payment currency\n` +
      `/setsupport CONTACT - Change support contact\n` +
      `/setinstructions TEXT - Add extra payment instructions\n` +
      `/price PLAN_ID AMOUNT - Change a plan price\n` +
      `/sales - View sales summary\n\n` +
      `Only use this bot from your private admin account.`
    );
  });

  bot.onText(/^\/pending$/, async msg => {
    if (!isAdmin(msg)) return;

    try {
      const result = await pool.query(
        `SELECT id, customer_phone, amount, currency, status, plan_snapshot
         FROM orders
         WHERE status IN
         ('payment_ready','payment_submitted','payment_approved')
         ORDER BY created_at DESC LIMIT 15`
      );

      if (!result.rows.length) {
        return bot.sendMessage(msg.chat.id, "No pending orders.");
      }

      for (const order of result.rows) {
        await bot.sendMessage(
          msg.chat.id,
          `ORDER: ${order.id}\n` +
          `Phone: ${order.customer_phone}\n` +
          `Plan: ${order.plan_snapshot.name}\n` +
          `Amount: ${order.currency} ${order.amount}\n` +
          `Status: ${order.status}`
        );
      }
    } catch (error) {
      console.error(error);
      bot.sendMessage(msg.chat.id, "Could not load orders.");
    }
  });

  bot.onText(/^\/plans$/, async msg => {
    if (!isAdmin(msg)) return;

    const result = await pool.query(
      "SELECT id, name, price, currency, validity, active FROM plans ORDER BY id"
    );

    const lines = result.rows.map(plan =>
      `${plan.id}. ${plan.name} — ${plan.price} ${plan.currency} — ${plan.validity} — ${plan.active ? "Active" : "Disabled"}`
    );

    bot.sendMessage(msg.chat.id, lines.join("\n") || "No plans found.");
  });

  bot.onText(/^\/payment$/, async msg => {
    if (!isAdmin(msg)) return;

    const p = await getPaymentSettings();

    bot.sendMessage(
      msg.chat.id,
      `ECOCASH SETTINGS\n\n` +
      `Number: ${p.ecocash_number || "Not set"}\n` +
      `Account: ${p.account_name || "Not set"}\n` +
      `Global amount: ${p.amount_override ?? "Uses individual plan prices"}\n` +
      `Currency: ${p.currency || "Uses plan currency"}\n` +
      `Support: ${p.support_contact || "Not set"}\n` +
      `Extra instructions: ${p.instructions || "None"}`
    );
  });

  async function updatePaymentField(field, value) {
    const payment = await getPaymentSettings();
    payment[field] = value;
    await savePaymentSettings(payment);
  }

  bot.onText(/^\/setnumber\s+(.+)$/i, async (msg, match) => {
    if (!isAdmin(msg)) return;

    const number = match[1].trim();

    if (!/^\+?[0-9\s()-]{7,20}$/.test(number)) {
      return bot.sendMessage(msg.chat.id, "Enter a valid EcoCash number.");
    }

    await updatePaymentField("ecocash_number", number);
    bot.sendMessage(msg.chat.id, "EcoCash receiving number updated.");
  });

  bot.onText(/^\/setname\s+(.+)$/i, async (msg, match) => {
    if (!isAdmin(msg)) return;

    await updatePaymentField("account_name", match[1].trim());
    bot.sendMessage(msg.chat.id, "EcoCash account name updated.");
  });

  bot.onText(/^\/setamount\s+(off|[0-9]+(?:\.[0-9]{1,2})?)$/i, async (msg, match) => {
    if (!isAdmin(msg)) return;

    const value = match[1].toLowerCase() === "off"
      ? null
      : Number(match[1]);

    await updatePaymentField("amount_override", value);

    bot.sendMessage(
      msg.chat.id,
      value === null
        ? "Global amount disabled. Each plan's own price will be used."
        : `Global payment amount set to ${value.toFixed(2)}.`
    );
  });

  bot.onText(/^\/setcurrency\s+([A-Za-z]{3,10})$/i, async (msg, match) => {
    if (!isAdmin(msg)) return;

    await updatePaymentField("currency", match[1].toUpperCase());
    bot.sendMessage(msg.chat.id, "Payment currency updated.");
  });

  bot.onText(/^\/setsupport\s+(.+)$/i, async (msg, match) => {
    if (!isAdmin(msg)) return;

    await updatePaymentField("support_contact", match[1].trim());
    bot.sendMessage(msg.chat.id, "Support contact updated.");
  });

  bot.onText(/^\/setinstructions\s+(.+)$/i, async (msg, match) => {
    if (!isAdmin(msg)) return;

    const instructions = match[1].trim();

    // Keep the requested customer payment instructions free of reference-number text.
    if (/reference|ref number|ref no/i.test(instructions)) {
      return bot.sendMessage(
        msg.chat.id,
        "Please remove reference-number wording from the payment instructions."
      );
    }

    await updatePaymentField("instructions", instructions);
    bot.sendMessage(msg.chat.id, "Extra payment instructions updated.");
  });

  bot.onText(/^\/price\s+(\d+)\s+([0-9]+(?:\.[0-9]{1,2})?)$/i, async (msg, match) => {
    if (!isAdmin(msg)) return;

    const result = await pool.query(
      "UPDATE plans SET price = $1 WHERE id = $2 RETURNING name, price, currency",
      [Number(match[2]), Number(match[1])]
    );

    if (!result.rows.length) {
      return bot.sendMessage(msg.chat.id, "Plan not found.");
    }

    const plan = result.rows[0];
    bot.sendMessage(
      msg.chat.id,
      `${plan.name} price updated to ${plan.price} ${plan.currency}.`
    );
  });

  bot.onText(/^\/sales$/, async msg => {
    if (!isAdmin(msg)) return;

    const result = await pool.query(
      `SELECT currency, COUNT(*) AS orders,
              COALESCE(SUM(amount),0) AS total
       FROM orders
       WHERE status = 'activated'
       GROUP BY currency`
    );

    if (!result.rows.length) {
      return bot.sendMessage(msg.chat.id, "No activated sales recorded yet.");
    }

    const report = result.rows.map(row =>
      `${row.currency}: ${row.orders} activated orders — ${row.total}`
    ).join("\n");

    bot.sendMessage(msg.chat.id, `ACTIVATED SALES\n\n${report}`);
  });

  // Payment review and activation buttons
  bot.on("callback_query", async query => {
    try {
      if (
        !ADMIN_ID ||
        String(query.from.id) !== String(ADMIN_ID) ||
        query.message?.chat?.type !== "private"
      ) {
        return bot.answerCallbackQuery(query.id, {
          text: "Access denied."
        });
      }

      const [action, orderId] = (query.data || "").split(":");

      if (!["approve", "reject", "activate"].includes(action)) return;

      if (action === "approve") {
        const result = await pool.query(
          `UPDATE orders
           SET status = 'payment_approved', updated_at = NOW()
           WHERE id = $1 AND status = 'payment_submitted'
           RETURNING id`,
          [orderId]
        );

        if (!result.rows.length) {
          return bot.answerCallbackQuery(query.id, {
            text: "Order is no longer awaiting payment review."
          });
        }

        await bot.sendMessage(
          ADMIN_ID,
          `Payment verified for order ${orderId}.\n\n` +
          `Now manually activate the customer's plan. After activation, confirm below.`,
          {
            reply_markup: {
              inline_keyboard: [[
                { text: "Confirm manual activation", callback_data: `activate:${orderId}` }
              ]]
            }
          }
        );

        await bot.answerCallbackQuery(query.id, { text: "Payment approved." });
        return;
      }

      if (action === "reject") {
        const result = await pool.query(
          `UPDATE orders
           SET status = 'rejected', updated_at = NOW()
           WHERE id = $1 AND status = 'payment_submitted'
           RETURNING id`,
          [orderId]
        );

        if (!result.rows.length) {
          return bot.answerCallbackQuery(query.id, {
            text: "Order is no longer awaiting review."
          });
        }

        await bot.sendMessage(
          ADMIN_ID,
          `Payment rejected for order ${orderId}.`
        );

        await bot.answerCallbackQuery(query.id, { text: "Payment rejected." });
        return;
      }

      if (action === "activate") {
        const result = await pool.query(
          `UPDATE orders
           SET status = 'activated',
               activation_confi
