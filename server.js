require("dotenv").config();

const express = require("express");
const helmet = require("helmet");
const { Pool } = require("pg");
const TelegramBot = require("node-telegram-bot-api");
const rateLimit = require("express-rate-limit");
const multer = require("multer");
const path = require("path");
const crypto = require("crypto");

// --------------------------------------------------
// CONFIGURATION
// --------------------------------------------------

const app = express();
const PORT = process.env.PORT || 3000;
const ADMIN_ID = process.env.TELEGRAM_ADMIN_ID;
const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;

if (!process.env.DATABASE_URL) {
  console.error("DATABASE_URL is missing.");
  process.exit(1);
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.PGSSL === "true"
    ? { rejectUnauthorized: false }
    : undefined,
  connectionTimeoutMillis: 10000
});

// Allow the inline styling used in the supplied index.html.
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", "data:"],
      fontSrc: ["'self'", "data:"],
      connectSrc: ["'self'"],
      objectSrc: ["'none'"],
      baseUri: ["'self'"],
      frameAncestors: ["'none'"]
    }
  }
}));

app.use(express.json({ limit: "1mb" }));

app.use("/api/", rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 100,
  standardHeaders: "draft-7",
  legacyHeaders: false
}));

app.use(express.static(path.join(__dirname, "public")));

const bot = BOT_TOKEN
  ? new TelegramBot(BOT_TOKEN, { polling: true })
  : null;

// --------------------------------------------------
// FILE UPLOAD CONFIGURATION
// --------------------------------------------------

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 5 * 1024 * 1024
  },
  fileFilter: (req, file, callback) => {
    const allowedTypes = [
      "image/jpeg",
      "image/png",
      "application/pdf"
    ];

    if (!allowedTypes.includes(file.mimetype)) {
      return callback(
        new Error("Only JPG, PNG and PDF files are accepted.")
      );
    }

    callback(null, true);
  }
});

// --------------------------------------------------
// DATABASE SETUP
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
      ADD COLUMN IF NOT EXISTS receipt_uploaded_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS activation_confirmed BOOLEAN NOT NULL DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();

    CREATE INDEX IF NOT EXISTS orders_status_idx
      ON orders(status);

    CREATE INDEX IF NOT EXISTS orders_created_idx
      ON orders(created_at);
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
    `INSERT INTO plans
     (name, data_amount, validity, price, currency)
     SELECT
       $1::varchar(100),
       $2::varchar(50),
       $3::varchar(50),
       $4::numeric(12,2),
       $5::varchar(10)
     WHERE NOT EXISTS (
       SELECT 1
       FROM plans
       WHERE name = $1::varchar(100)
     )`,
    plan
  );
}

  await pool.query(`
    INSERT INTO settings (key, value)
    VALUES (
      'payment',
      '{"amount_override":null,"currency":null,"instructions":""}'::jsonb
    )
    ON CONFLICT (key) DO NOTHING
  `);

  console.log("Database setup completed.");
}

// --------------------------------------------------
// COMMON FUNCTIONS
// --------------------------------------------------

function isAdmin(msg) {
  return Boolean(
    ADMIN_ID &&
    msg.chat &&
    msg.chat.type === "private" &&
    String(msg.from.id) === String(ADMIN_ID)
  );
}

function isValidOrderId(id) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id);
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

async function updatePaymentField(field, value) {
  const settings = await getPaymentSettings();
  settings[field] = value;
  await savePaymentSettings(settings);
}

async function notifyAdmin(message, options = {}) {
  if (!bot || !ADMIN_ID) return;

  try {
    await bot.sendMessage(ADMIN_ID, message, options);
  } catch (error) {
    console.error("Telegram notification failed:", error.message);
  }
}

async function adminCommand(msg, callback) {
  if (!isAdmin(msg)) {
    if (bot) {
      await bot.sendMessage(msg.chat.id, "Access denied.");
    }
    return;
  }

  try {
    await callback();
  } catch (error) {
    console.error("Telegram admin command error:", error);
    await bot.sendMessage(
      msg.chat.id,
      "Something went wrong. Please try again."
    );
  }
}

function paymentSnapshot(payment, plan) {
  const override = payment.amount_override;

  const amount = override !== null && override !== undefined
    ? Number(override)
    : Number(plan.price);

  const currency = payment.currency || plan.currency;

  if (!Number.isFinite(amount) || amount < 0) {
    throw new Error("Invalid payment amount configuration.");
  }

  return {
    method: "EcoCash",
    ecocash_number: payment.ecocash_number || "",
    account_name: payment.account_name || "",
    amount,
    currency,
    support_contact: payment.support_contact || "",
    instructions: payment.instructions || "",
    plan_name: plan.name
  };
}

// --------------------------------------------------
// CUSTOMER API: GET PLANS
// --------------------------------------------------

app.get("/api/plans", async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, name, data_amount, validity,
              price, currency, description
       FROM plans
       WHERE active = TRUE
       ORDER BY id`
    );

    res.json(result.rows);
  } catch (error) {
    console.error("Plan loading error:", error);
    res.status(500).json({
      error: "Unable to load available plans."
    });
  }
});

// --------------------------------------------------
// CUSTOMER API: CREATE ORDER
// --------------------------------------------------

app.post("/api/orders", async (req, res) => {
  try {
    const { phone, reference, planId } = req.body;

    if (
      typeof phone !== "string" ||
      !/^\+?[0-9\s()-]{7,20}$/.test(phone.trim())
    ) {
      return res.status(400).json({
        error: "Enter a valid mobile number."
      });
    }

    if (
      typeof reference !== "string" ||
      !/^[0-9]{4}$/.test(reference)
    ) {
      return res.status(400).json({
        error: "Enter exactly four digits for your customer reference."
      });
    }

    const numericPlanId = Number(planId);

    if (!Number.isSafeInteger(numericPlanId) || numericPlanId < 1) {
      return res.status(400).json({
        error: "Please select a valid plan."
      });
    }

    const planResult = await pool.query(
      `SELECT * FROM plans
       WHERE id = $1 AND active = TRUE`,
      [numericPlanId]
    );

    if (!planResult.rows.length) {
      return res.status(404).json({
        error: "This plan is unavailable."
      });
    }

    const plan = planResult.rows[0];
    const payment = await getPaymentSettings();

    if (!payment.ecocash_number || !payment.account_name) {
      return res.status(503).json({
        error: "Payment details are not configured yet. Please try again later."
      });
    }

    const paymentDetails = paymentSnapshot(payment, plan);

    const planDetails = {
      id: plan.id,
      name: plan.name,
      data_amount: plan.data_amount,
      validity: plan.validity,
      price: Number(plan.price),
      currency: plan.currency
    };

    const orderId = crypto.randomUUID();

    await pool.query(
      `INSERT INTO orders (
        id,
        customer_phone,
        customer_reference,
        plan_id,
        plan_snapshot,
        payment_snapshot,
        amount,
        currency,
        status
      )
      VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7,$8,'payment_ready')`,
      [
        orderId,
        phone.trim(),
        reference,
        plan.id,
        JSON.stringify(planDetails),
        JSON.stringify(paymentDetails),
        paymentDetails.amount,
        paymentDetails.currency
      ]
    );

    await notifyAdmin(
      `NEW CUSTOMER ORDER\n\n` +
      `Order: ${orderId}\n` +
      `Phone: ${phone.trim()}\n` +
      `Customer reference: ${reference}\n` +
      `Plan: ${plan.name}\n` +
      `Validity: ${plan.validity}\n` +
      `Amount: ${paymentDetails.currency} ${paymentDetails.amount.toFixed(2)}\n` +
      `Status: Awaiting payment screenshot`
    );

    res.status(201).json({
      id: orderId,
      status: "payment_ready",
      payment_snapshot: paymentDetails
    });

  } catch (error) {
    console.error("Order creation error:", error);

    res.status(500).json({
      error: "Unable to create your order. Please try again."
    });
  }
});

// --------------------------------------------------
// CUSTOMER API: CHECK ORDER STATUS
// --------------------------------------------------

app.get("/api/orders/:id", async (req, res) => {
  try {
    if (!isValidOrderId(req.params.id)) {
      return res.status(400).json({
        error: "Invalid order ID."
      });
    }

    const result = await pool.query(
      `SELECT id, status, payment_snapshot
       FROM orders
       WHERE id = $1`,
      [req.params.id]
    );

    if (!result.rows.length) {
      return res.status(404).json({
        error: "Order not found."
      });
    }

    res.json(result.rows[0]);

  } catch (error) {
    console.error("Order status error:", error);

    res.status(500).json({
      error: "Unable to check order status."
    });
  }
});

// --------------------------------------------------
// CUSTOMER API: UPLOAD PAYMENT SCREENSHOT
// --------------------------------------------------

app.post(
  "/api/orders/:id/screenshot",
  upload.single("receipt"),
  async (req, res) => {
    try {
      if (!isValidOrderId(req.params.id)) {
        return res.status(400).json({
          error: "Invalid order ID."
        });
      }

      if (!req.file) {
        return res.status(400).json({
          error: "Please select a valid screenshot."
        });
      }

      const result = await pool.query(
        `UPDATE orders
         SET receipt_data = $1,
             receipt_mime = $2,
             receipt_name = $3,
             receipt_uploaded_at = NOW(),
             status = 'payment_submitted',
             updated_at = NOW()
         WHERE id = $4
           AND status = 'payment_ready'
         RETURNING id, customer_phone, customer_reference,
                   plan_snapshot, amount, currency`,
        [
          req.file.buffer,
          req.file.mimetype,
          path.basename(req.file.originalname).slice(0, 255),
          req.params.id
        ]
      );

      if (!result.rows.length) {
        return res.status(409).json({
          error: "This order cannot accept another screenshot."
        });
      }

      const order = result.rows[0];

      const caption =
        `PAYMENT SCREENSHOT RECEIVED\n\n` +
        `Order: ${order.id}\n` +
        `Phone: ${order.customer_phone}\n` +
        `Customer reference: ${order.customer_reference}\n` +
        `Plan: ${order.plan_snapshot.name}\n` +
        `Amount: ${order.currency} ${Number(order.amount).toFixed(2)}\n\n` +
        `Please inspect the receipt before approving payment.`;

      const keyboard = {
        inline_keyboard: [[
          {
            text: "Approve payment",
            callback_data: `approve:${order.id}`
          },
          {
            text: "Reject payment",
            callback_data: `reject:${order.id}`
          }
        ]]
      };

      if (bot && ADMIN_ID) {
        try {
          await bot.sendDocument(
            ADMIN_ID,
            req.file.buffer,
            {
              caption,
              reply_markup: keyboard
            },
            {
              filename: path.basename(req.file.originalname),
              contentType: req.file.mimetype
            }
          );
        } catch (error) {
          console.error("Telegram receipt delivery failed:", error.message);

          await notifyAdmin(caption, {
            reply_markup: keyboard
          });
        }
      }

      res.json({
        success: true,
        status: "payment_submitted"
      });

    } catch (error) {
      console.error("Screenshot upload error:", error);

      res.status(500).json({
        error: "Unable to upload screenshot."
      });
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

  // START COMMAND
  bot.onText(/^\/start$/, msg => {
    adminCommand(msg, async () => {
      await bot.sendMessage(
        msg.chat.id,
        `STARLINK TO CELL ADMIN PANEL\n\n` +
        `/pending - View pending orders\n` +
        `/plans - View all plans\n` +
        `/payment - View EcoCash settings\n\n` +
        `/setnumber NUMBER - Set receiving number\n` +
        `/setname NAME - Set account name\n` +
        `/setamount AMOUNT - Set global payment amount\n` +
        `/setamount off - Use individual plan prices\n` +
        `/setcurrency USD - Set currency\n` +
        `/setsupport CONTACT - Set support contact\n` +
        `/setinstructions TEXT - Set extra payment instructions\n\n` +
        `/price ID AMOUNT - Change plan price\n` +
        `/planname ID NAME - Change plan name\n` +
        `/plandata ID DATA - Change plan data size\n` +
        `/planvalidity ID TEXT - Change plan validity\n` +
        `/planactive ID on - Enable a plan\n` +
        `/planactive ID off - Disable a plan\n` +
        `/sales - View activated sales\n\n` +
        `Only your authorized private Telegram account can use these commands.`
      );
    });
  });

  // PENDING ORDERS
  bot.onText(/^\/pending$/, msg => {
    adminCommand(msg, async () => {
      const result = await pool.query(
        `SELECT id, customer_phone, amount, currency,
                status, plan_snapshot
         FROM orders
         WHERE status IN (
           'payment_ready',
           'payment_submitted',
           'payment_approved',
           'awaiting_activation'
         )
         ORDER BY created_at DESC
         LIMIT 20`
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
    });
  });

  // LIST PLANS
  bot.onText(/^\/plans$/, msg => {
    adminCommand(msg, async () => {
      const result = await pool.query(
        `SELECT id, name, data_amount, validity,
                price, currency, active
         FROM plans ORDER BY id`
      );

      const lines = result.rows.map(plan =>
        `${plan.id}. ${plan.name}\n` +
        `${plan.data_amount} | ${plan.validity}\n` +
        `${plan.price} ${plan.currency}\n` +
        `Status: ${plan.active ? "Active" : "Disabled"}`
      );

      await bot.sendMessage(
        msg.chat.id,
        lines.join("\n\n") || "No plans found."
      );
    });
  });

  // PAYMENT SETTINGS
  bot.onText(/^\/payment$/, msg => {
    adminCommand(msg, async () => {
      const p = await getPaymentSettings();

      await bot.sendMessage(
        msg.chat.id,
        `ECOCASH SETTINGS\n\n` +
        `Number: ${p.ecocash_number || "Not set"}\n` +
        `Account: ${p.account_name || "Not set"}\n` +
        `Global amount: ${p.amount_override ?? "Individual plan prices"}\n` +
        `Currency: ${p.currency || "Plan currency"}\n` +
        `Support: ${p.support_contact || "Not set"}\n` +
        `Instructions: ${p.instructions || "None"}`
      );
    });
  });

  // CHANGE ECOCASH NUMBER
  bot.onText(/^\/setnumber\s+(.+)$/i, msg => {
    adminCommand(msg, async () => {
      const number = msg.text.match(/^\/setnumber\s+(.+)$/i)[1].trim();

      if (!/^\+?[0-9\s()-]{7,20}$/.test(number)) {
        return bot.sendMessage(msg.chat.id, "Enter a valid EcoCash number.");
      }

      await updatePaymentField("ecocash_number", number);
      await bot.sendMessage(msg.chat.id, "EcoCash receiving number updated.");
    });
  });

  // CHANGE ACCOUNT NAME
  bot.onText(/^\/setname\s+(.+)$/i, msg => {
    adminCommand(msg, async () => {
      const name = msg.text.match(/^\/setname\s+(.+)$/i)[1].trim();

      await updatePaymentField("account_name", name);
      await bot.sendMessage(msg.chat.id, "Account name updated.");
    });
  });

  // CHANGE GLOBAL AMOUNT
  bot.onText(/^\/setamount\s+(off|[0-9]+(?:\.[0-9]{1,2})?)$/i, msg => {
    adminCommand(msg, async () => {
      const valueText = msg.text.match(
        /^\/setamount\s+(off|[0-9]+(?:\.[0-9]{1,2})?)$/i
      )[1].toLowerCase();

      const value = valueText === "off"
        ? null
        : Number(valueText);

      await updatePaymentField("amount_override", value);

      await bot.sendMessage(
        msg.chat.id,
        value === null
          ? "Global amount disabled. Individual plan prices will be used."
          : `Global amount set to ${value.toFixed(2)}.`
      );
    });
  });

  // CHANGE CURRENCY
  bot.onText(/^\/setcurrency\s+([A-Za-z]{3,10})$/i, msg => {
    adminCommand(msg, async () => {
      const currency = msg.text.match(
        /^\/setcurrency\s+([A-Za-z]{3,10})$/i
      )[1].toUpperCase();

      await updatePaymentField("currency", currency);
      await bot.sendMessage(msg.chat.id, "Payment currency updated.");
    });
  });

  // CHANGE SUPPORT CONTACT
  bot.onText(/^\/setsupport\s+(.+)$/i, msg => {
    adminCommand(msg, async () => {
      const contact = msg.text.match(/^\/setsupport\s+(.+)$/i)[1].trim();

      await updatePaymentField("support_contact", contact);
      await bot.sendMessage(msg.chat.id, "Support contact updated.");
    });
  });

  // CHANGE EXTRA PAYMENT INSTRUCTIONS
  bot.onText(/^\/setinstructions\s+(.+)$/i, msg => {
    adminCommand(msg, async () => {
      const instructions = msg.text.match(
        /^\/setinstructions\s+(.+)$/i
      )[1].trim();

      if (/reference|ref number|ref no/i.test(instructions)) {
        return bot.sendMessage(
          msg.chat.id,
          "Remove reference-number wording from payment instructions."
        );
      }

      await updatePaymentField("instructions", instructions);

      await bot.sendMessage(
        msg.chat.id,
        "Extra payment instructions updated."
      );
    });
  });

  // CHANGE PLAN PRICE
  bot.onText(/^\/price\s+(\d+)\s+([0-9]+(?:\.[0-9]{1,2})?)$/i, msg => {
    adminCommand(msg, async () => {
      const match = msg.text.match(
        /^\/price\s+(\d+)\s+([0-9]+(?:\.[0-9]{1,2})?)$/i
      );

      const result = await pool.query(
        `UPDATE plans
         SET price = $1
         WHERE id = $2
         RETURNING name, price, currency`,
        [Number(match[2]), Number(match[1])]
      );

      if (!result.rows.length) {
        return bot.sendMessage(msg.chat.id, "Plan not found.");
      }

      const plan = result.rows[0];

      await bot.sendMessage(
        msg.chat.id,
        `${plan.name} price updated to ${plan.price} ${plan.currency}.`
      );
    });
  });

  // CHANGE PLAN NAME
  bot.onText(/^\/planname\s+(\d+)\s+(.+)$/i, msg => {
    adminCommand(msg, async () => {
      const match = msg.text.match(/^\/planname\s+(\d+)\s+(.+)$/i);

      const result = await pool.query(
        `UPDATE plans SET name = $1
         WHERE id = $2 RETURNING id, name`,
        [match[2].trim(), Number(match[1])]
      );

      await bot.sendMessage(
        msg.chat.id,
        result.rows.length
          ? `Plan ${match[1]} renamed to ${result.rows[0].name}.`
          : "Plan not found."
      );
    });
  });

  // CHANGE PLAN DATA SIZE
  bot.onText(/^\/plandata\s+(\d+)\s+(.+)$/i, msg => {
    adminCommand(msg, async () => {
      const match = msg.text.match(/^\/plandata\s+(\d+)\s+(.+)$/i);

      const result = await pool.query(
        `UPDATE plans SET data_amount = $1
         WHERE id = $2 RETURNING name`,
        [match[2].trim(), Number(match[1])]
      );

      await bot.sendMessage(
        msg.chat.id,
        result.rows.length
          ? `Data size updated for ${result.rows[0].name}.`
          : "Plan not found."
      );
    });
  });

  // CHANGE PLAN VALIDITY
  bot.onText(/^\/planvalidity\s+(\d+)\s+(.+)$/i, msg => {
    adminCommand(msg, async () => {
      const match = msg.text.match(/^\/planvalidity\s+(\d+)\s+(.+)$/i);

      const result = await pool.query(
        `UPDATE plans SET validity = $1
         WHERE id = $2 RETURNING name`,
        [match[2].trim(), Number(match[1])]
      );

      await bot.sendMessage(
        msg.chat.id,
        result.rows.length
          ? `Validity updated for ${result.rows[0].name}.`
          : "Plan not found."
      );
    });
  });

  // ENABLE OR DISABLE PLAN
  bot.onText(/^\/planactive\s+(\d+)\s+(on|off)$/i, msg => {
    adminCommand(msg, async () => {
      const match = msg.text.match(
        /^\/planactive\s+(\d+)\s+(on|off)$/i
      );

      const active = match[2].toLowerCase() === "on";

      const result = await pool.query(
        `UPDATE plans SET active = $1
         WHERE id = $2 RETURNING name`,
        [active, Number(match[1])]
      );

      await bot.sendMessage(
        msg.chat.id,
        result.rows.length
          ? `${result.rows[0].name} is now ${active ? "active" : "disabled"}.`
          : "Plan not found."
      );
    });
  });

  // SALES REPORT
  bot.onText(/^\/sales$/, msg => {
    adminCommand(msg, async () => {
      const result = await pool.query(
        `SELECT currency,
                COUNT(*) AS orders,
                COALESCE(SUM(amount), 0) AS total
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

      await bot.sendMessage(msg.chat.id, `ACTIVATED SALES\n\n${report}`);
    });
  });

  // ------------------------------------------------
  // PAYMENT APPROVAL, REJECTION AND ACTIVATION
  // ------------------------------------------------

  bot.on("callback_query", async query => {
    try {
      const authorized =
        ADMIN_ID &&
        String(query.from.id) === String(ADMIN_ID) &&
        query.message?.chat?.type === "private";

      if (!authorized) {
        return bot.answerCallbackQuery(query.id, {
          text: "Access denied."
        });
      }

      const parts = (query.data || "").split(":");
      const action = parts[0];
      const orderId = parts[1];

      if (
        !["approve", "reject", "activate"].includes(action) ||
        !isValidOrderId(orderId)
      ) {
        return bot.answerCallbackQuery(query.id, {
          text: "Invalid action."
        });
      }

      // APPROVE PAYMENT
      if (action === "approve") {
        const result = await pool.query(
          `UPDATE orders
           SET status = 'payment_approved',
               updated_at = NOW()
           WHERE id = $1
             AND status = 'payment_submitted'
           RETURNING id`,
          [orderId]
        );

        if (!result.rows.length) {
          return bot.answerCallbackQuery(query.id, {
            text: "This order is no longer awaiting review."
          });
        }

        await bot.sendMessage(
          ADMIN_ID,
          `PAYMENT APPROVED\n\n` +
          `Order: ${orderId}\n\n` +
          `Now manually activate the customer's service.\n` +
          `Only press the button after activation is completed.`,
          {
            reply_markup: {
              inline_keyboard: [[
                {
                  text: "Confirm manual activation",
                  callback_data: `activate:${orderId}`
                }
              ]]
            }
          }
        );

        await bot.answerCallbackQuery(query.id, {
          text: "Payment approved."
        });

        return;
      }

      // REJECT PAYMENT
      if (action === "reject") {
        const result = await pool.query(
          `UPDATE orders
           SET status = 'rejected',
               updated_at = NOW()
           WHERE id = $1
             AND status = 'payment_submitted'
           RETURNING id`,
          [orderId]
        );

        if (!result.rows.length) {
          return bot.answerCallbackQuery(query.id, {
            text: "This order is no longer awaiting review."
          });
        }

        await bot.sendMessage(
          ADMIN_ID,
          `PAYMENT REJECTED\n\nOrder: ${orderId}`
        );

        await bot.answerCallbackQuery(query.id, {
          text: "Payment rejected."
        });

        return;
      }

      // CONFIRM MANUAL ACTIVATION
      if (action === "activate") {
        const result = await pool.query(
          `UPDATE orders
           SET status = 'activated',
               activation_confirmed = TRUE,
               updated_at = NOW()
           WHERE id = $1
             AND status = 'payment_approved'
           RETURNING id, customer_phone, plan_snapshot`,
          [orderId]
        );

        if (!result.rows.length) {
          return bot.answerCallbackQuery(query.id, {
            text: "Order is not awaiting activation confirmation."
          });
        }

        const order = result.rows[0];

        await bot.sendMessage(
          ADMIN_ID,
          `ACTIVATION CONFIRMED\n\n` +
          `Order: ${order.id}\n` +
          `Phone: ${order.customer_phone}\n` +
          `Plan: ${order.plan_snapshot.name}\n\n` +
          `The customer website will now display success.`
        );

        await bot.answerCallbackQuery(query.id, {
          text: "Manual activation confirmed."
        });
      }

    } catch (error) {
      console.error("Telegram button error:", error);

      try {
        await bot.answerCallbackQuery(query.id, {
          text: "An error occurred. Please try again."
        });
      } catch (_) {}
    }
  });
}

// --------------------------------------------------
// ERROR HANDLING
// --------------------------------------------------

app.use((error, req, res, next) => {
  if (error instanceof multer.MulterError) {
    if (error.code === "LIMIT_FILE_SIZE") {
      return res.status(400).json({
        error: "File is too large. Maximum size is 5 MB."
      });
    }

    return res.status(400).json({
      error: "File upload failed."
    });
  }

  if (error) {
    console.error("Application error:", error.message);

    return res.status(400).json({
      error: error.message || "Something went wrong."
    });
  }

  next();
});

// --------------------------------------------------
// HEALTH CHECK
// --------------------------------------------------

app.get("/api/health", async (req, res) => {
  try {
    await pool.query("SELECT 1");

    res.json({
      status: "ok",
      database: "connected",
      telegram: bot ? "configured" : "not configured"
    });
  } catch (error) {
    res.status(503).json({
      status: "error",
      database: "unavailable"
    });
  }
});

// --------------------------------------------------
// START SERVER
// --------------------------------------------------

async function startServer() {
  try {
    await setupDatabase();

    app.listen(PORT, "0.0.0.0", () => {
      console.log(`Starlink to Cell running on port ${PORT}`);
    });

  } catch (error) {
    console.error("Server startup failed:", error);
    process.exit(1);
  }
}

startServer();

// --------------------------------------------------
// GRACEFUL SHUTDOWN
// --------------------------------------------------

async function shutdown() {
  console.log("Shutting down Starlink to Cell...");

  if (bot) {
    try {
      await bot.stopPolling();
    } catch (error) {
      console.error("Telegram shutdown error:", error.message);
    }
  }

  try {
    await pool.end();
  } catch (error) {
    console.error("Database shutdown error:", error.message);
  }

  process.exit(0);
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
