require("dotenv").config();

const express = require("express");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");
const multer = require("multer");
const { Pool } = require("pg");
const TelegramBot = require("node-telegram-bot-api");
const crypto = require("crypto");
const path = require("path");

// ======================================================
// CONFIGURATION
// ======================================================

const app = express();

const PORT = process.env.PORT || 3000;
const ADMIN_ID = String(process.env.TELEGRAM_ADMIN_ID || "");
const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || "";

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl:
    process.env.PGSSL === "true"
      ? { rejectUnauthorized: false }
      : false,
});

const bot = BOT_TOKEN
  ? new TelegramBot(BOT_TOKEN, { polling: true })
  : null;

if (bot) {
  bot.on("polling_error", (error) => {
    console.error("Telegram polling error:", error.message);
  });
}

// ======================================================
// SECURITY AND MIDDLEWARE
// ======================================================

app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", "data:", "blob:"],
        connectSrc: ["'self'"],
        objectSrc: ["'none'"],
        upgradeInsecureRequests: null,
      },
    },
  })
);

app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ extended: true }));

app.use(
  rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 100,
    standardHeaders: "draft-7",
    legacyHeaders: false,
  })
);

app.use(express.static(path.join(__dirname, "public")));

// ======================================================
// FILE UPLOAD CONFIGURATION
// ======================================================

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 5 * 1024 * 1024,
  },
  fileFilter: (req, file, callback) => {
    const allowed = [
      "image/jpeg",
      "image/png",
      "application/pdf",
    ];

    if (!allowed.includes(file.mimetype)) {
      return callback(
        new Error("Only JPG, PNG and PDF files are allowed.")
      );
    }

    callback(null, true);
  },
});

// ======================================================
// DEFAULT PLANS
// ======================================================

const defaultPlans = [
  {
    name: "5GB",
    data_amount: "5GB",
    validity: "2 days",
    price: 0,
    currency: "USD",
  },
  {
    name: "15GB",
    data_amount: "15GB",
    validity: "7 days",
    price: 0.99,
    currency: "USD",
  },
  {
    name: "35GB",
    data_amount: "35GB",
    validity: "14 days",
    price: 1.99,
    currency: "USD",
  },
  {
    name: "50GB",
    data_amount: "50GB",
    validity: "21 days",
    price: 2.99,
    currency: "USD",
  },
  {
    name: "Monthly Unlimited",
    data_amount: "Unlimited",
    validity: "30 days",
    price: 3.99,
    currency: "USD",
  },
];

// ======================================================
// DATABASE INITIALIZATION
// ======================================================

async function initializeDatabase() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS plans (
      id SERIAL PRIMARY KEY,
      name VARCHAR(100) NOT NULL,
      data_amount VARCHAR(50) NOT NULL,
      validity VARCHAR(50) NOT NULL,
      price NUMERIC(12,2) NOT NULL DEFAULT 0,
      currency VARCHAR(10) NOT NULL DEFAULT 'USD',
      active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS settings (
      key VARCHAR(100) PRIMARY KEY,
      value JSONB NOT NULL DEFAULT '{}'::jsonb,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

await pool.query(`
  ALTER TABLE settings
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
`);
  
  await pool.query(`
    CREATE TABLE IF NOT EXISTS orders (
      id UUID PRIMARY KEY,
      phone VARCHAR(50) NOT NULL,
      reference VARCHAR(4) NOT NULL,
      plan_id INTEGER REFERENCES plans(id),
      plan_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
      payment_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
      status VARCHAR(50) NOT NULL DEFAULT 'payment_ready',
      receipt BYTEA,
      receipt_mimetype VARCHAR(100),
      receipt_name VARCHAR(255),
      receipt_uploaded_at TIMESTAMP,
      activation_confirmed BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // Add columns safely for existing databases.

  await pool.query(`
    ALTER TABLE plans
    ADD COLUMN IF NOT EXISTS active BOOLEAN NOT NULL DEFAULT TRUE
  `);

  await pool.query(`
    ALTER TABLE plans
    ADD COLUMN IF NOT EXISTS currency VARCHAR(10) NOT NULL DEFAULT 'USD'
  `);

  await pool.query(`
    ALTER TABLE orders
    ADD COLUMN IF NOT EXISTS plan_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb
  `);

  await pool.query(`
    ALTER TABLE orders
    ADD COLUMN IF NOT EXISTS payment_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb
  `);

  await pool.query(`
    ALTER TABLE orders
    ADD COLUMN IF NOT EXISTS receipt BYTEA
  `);

  await pool.query(`
    ALTER TABLE orders
    ADD COLUMN IF NOT EXISTS receipt_mimetype VARCHAR(100)
  `);

  await pool.query(`
    ALTER TABLE orders
    ADD COLUMN IF NOT EXISTS receipt_name VARCHAR(255)
  `);

  await pool.query(`
    ALTER TABLE orders
    ADD COLUMN IF NOT EXISTS receipt_uploaded_at TIMESTAMP
  `);

  await pool.query(`
    ALTER TABLE orders
    ADD COLUMN IF NOT EXISTS activation_confirmed BOOLEAN NOT NULL DEFAULT FALSE
  `);

  await pool.query(`
    ALTER TABLE orders
    ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  `);

  // Seed default plans only when the plan name does not exist.

  for (const plan of defaultPlans) {
    await pool.query(
      `
      INSERT INTO plans
        (name, data_amount, validity, price, currency)
      SELECT
        $1::varchar(100),
        $2::varchar(50),
        $3::varchar(50),
        $4::numeric(12,2),
        $5::varchar(10)
      WHERE NOT EXISTS (
        SELECT 1 FROM plans
        WHERE name = $1::varchar(100)
      )
      `,
      [
        plan.name,
        plan.data_amount,
        plan.validity,
        plan.price,
        plan.currency,
      ]
    );
  }

  // Default payment settings.

  const defaultPaymentSettings = {
    method: "EcoCash",
    number: "",
    account_name: "",
    currency: "USD",
    amount_override: null,
    support: "",
    instructions: "",
  };

  await pool.query(
    `
    INSERT INTO settings (key, value)
    VALUES ('payment', $1::jsonb)
    ON CONFLICT (key) DO NOTHING
    `,
    [JSON.stringify(defaultPaymentSettings)]
  );

  console.log("Database initialized successfully.");
}

// ======================================================
// HELPER FUNCTIONS
// ======================================================

function isAdmin(userId) {
  return ADMIN_ID && String(userId) === ADMIN_ID;
}

function validUuid(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
    String(value)
  );
}

async function getPaymentSettings() {
  const result = await pool.query(
    "SELECT value FROM settings WHERE key = 'payment'"
  );

  return result.rows[0]?.value || {};
}

async function savePaymentSettings(settings) {
  await pool.query(
    `
    INSERT INTO settings (key, value, updated_at)
    VALUES ('payment', $1::jsonb, NOW())
    ON CONFLICT (key)
    DO UPDATE SET
      value = EXCLUDED.value,
      updated_at = NOW()
    `,
    [JSON.stringify(settings)]
  );
}

async function notifyAdmin(message, options = {}) {
  if (!bot || !ADMIN_ID) {
    console.error("Telegram notification skipped: bot or admin ID missing.");
    return;
  }

  try {
    await bot.sendMessage(ADMIN_ID, message, options);
  } catch (error) {
    console.error("Telegram notification failed:", error.message);
  }
}

function paymentInstructions(settings) {
  let message = `💳 PAYMENT DETAILS

Method: ${settings.method || "EcoCash"}
Number: ${settings.number}
Account Name: ${settings.account_name}
Amount: ${settings.amount} ${settings.currency}

${settings.instructions || ""}`;

  if (settings.support) {
    message += `\n\nSupport: ${settings.support}`;
  }

  return message;
}

// ======================================================
// TELEGRAM ADMIN COMMANDS
// ======================================================

if (bot) {
  bot.onText(/^\/start$/, async (msg) => {
    if (!isAdmin(msg.from.id)) return;

    bot.sendMessage(
      msg.chat.id,
      `🚀 STARLINK TO CELL ADMIN PANEL

Available commands:

/pending - View pending orders
/plans - View all plans
/payment - View payment settings
/setnumber NUMBER - Set EcoCash number
/setname NAME - Set account name
/setamount AMOUNT - Set global payment amount
/setamount off - Use individual plan prices
/setcurrency USD - Set currency
/setsupport CONTACT - Set support contact
/setinstructions TEXT - Set payment instructions

Plan management:

/price PLAN_ID AMOUNT
/planname PLAN_ID NAME
/plandata PLAN_ID DATA
/planvalidity PLAN_ID TEXT
/planactive PLAN_ID on
/planactive PLAN_ID off

/sales - View sales summary`
    );
  });

  // ----------------------------------------------------
  // PENDING ORDERS
  // ----------------------------------------------------

  bot.onText(/^\/pending$/, async (msg) => {
    if (!isAdmin(msg.from.id)) return;

    try {
      const result = await pool.query(`
        SELECT id, phone, reference, status, plan_snapshot, created_at
        FROM orders
        WHERE status IN (
          'trial_requested',
          'payment_ready',
          'payment_submitted',
          'payment_approved',
          'awaiting_activation'
        )
        ORDER BY created_at DESC
        LIMIT 30
      `);

      if (!result.rows.length) {
        return bot.sendMessage(msg.chat.id, "No pending orders.");
      }

      for (const order of result.rows) {
        const plan = order.plan_snapshot || {};

        await bot.sendMessage(
          msg.chat.id,
          `📦 ORDER

ID: ${order.id}
Phone: ${order.phone}
Customer reference: ${order.reference}
Plan: ${plan.name || "Unknown"}
Status: ${order.status}
Created: ${order.created_at}`
        );
      }
    } catch (error) {
      console.error(error);
      bot.sendMessage(msg.chat.id, "Could not retrieve pending orders.");
    }
  });

  // ----------------------------------------------------
  // VIEW PLANS
  // ----------------------------------------------------

  bot.onText(/^\/plans$/, async (msg) => {
    if (!isAdmin(msg.from.id)) return;

    try {
      const result = await pool.query(
        "SELECT * FROM plans ORDER BY id ASC"
      );

      if (!result.rows.length) {
        return bot.sendMessage(msg.chat.id, "No plans found.");
      }

      for (const plan of result.rows) {
        await bot.sendMessage(
          msg.chat.id,
          `PLAN ID: ${plan.id}
Name: ${plan.name}
Data: ${plan.data_amount}
Validity: ${plan.validity}
Price: ${plan.price} ${plan.currency}
Active: ${plan.active ? "Yes" : "No"}`
        );
      }
    } catch (error) {
      console.error(error);
      bot.sendMessage(msg.chat.id, "Unable to retrieve plans.");
    }
  });

  // ----------------------------------------------------
  // VIEW PAYMENT SETTINGS
  // ----------------------------------------------------

  bot.onText(/^\/payment$/, async (msg) => {
    if (!isAdmin(msg.from.id)) return;

    try {
      const settings = await getPaymentSettings();

      bot.sendMessage(
        msg.chat.id,
        `💳 PAYMENT SETTINGS

Method: ${settings.method || ""}
Number: ${settings.number || "Not set"}
Account name: ${settings.account_name || "Not set"}
Currency: ${settings.currency || "USD"}
Amount override: ${
          settings.amount_override === null ||
          settings.amount_override === undefined
            ? "OFF"
            : settings.amount_override
        }
Support: ${settings.support || "Not set"}
Instructions: ${settings.instructions || "Not set"}`
      );
    } catch (error) {
      console.error(error);
      bot.sendMessage(msg.chat.id, "Unable to retrieve payment settings.");
    }
  });

  // ----------------------------------------------------
  // SET PAYMENT NUMBER
  // ----------------------------------------------------

  bot.onText(/^\/setnumber\s+(.+)$/i, async (msg, match) => {
    if (!isAdmin(msg.from.id)) return;

    const settings = await getPaymentSettings();
    settings.number = match[1].trim();

    await savePaymentSettings(settings);

    bot.sendMessage(msg.chat.id, "✅ EcoCash number updated.");
  });

  // ----------------------------------------------------
  // SET ACCOUNT NAME
  // ----------------------------------------------------

  bot.onText(/^\/setname\s+(.+)$/i, async (msg, match) => {
    if (!isAdmin(msg.from.id)) return;

    const settings = await getPaymentSettings();
    settings.account_name = match[1].trim();

    await savePaymentSettings(settings);

    bot.sendMessage(msg.chat.id, "✅ Account name updated.");
  });

  // ----------------------------------------------------
  // SET PAYMENT AMOUNT
  // ----------------------------------------------------

  bot.onText(/^\/setamount\s+(.+)$/i, async (msg, match) => {
    if (!isAdmin(msg.from.id)) return;

    const settings = await getPaymentSettings();
    const value = match[1].trim().toLowerCase();

    if (value === "off") {
      settings.amount_override = null;
    } else {
      const amount = Number(value);

      if (!Number.isFinite(amount) || amount < 0) {
        return bot.sendMessage(msg.chat.id, "Invalid amount.");
      }

      settings.amount_override = amount;
    }

    await savePaymentSettings(settings);

    bot.sendMessage(
      msg.chat.id,
      settings.amount_override === null
        ? "✅ Global amount override disabled. Plan prices will be used."
        : `✅ Global payment amount set to ${settings.amount_override}.`
    );
  });

  // ----------------------------------------------------
  // SET CURRENCY
  // ----------------------------------------------------

  bot.onText(/^\/setcurrency\s+(.+)$/i, async (msg, match) => {
    if (!isAdmin(msg.from.id)) return;

    const settings = await getPaymentSettings();
    settings.currency = match[1].trim().toUpperCase();

    await savePaymentSettings(settings);

    bot.sendMessage(msg.chat.id, "✅ Currency updated.");
  });

  // ----------------------------------------------------
  // SET SUPPORT CONTACT
  // ----------------------------------------------------

  bot.onText(/^\/setsupport\s+(.+)$/i, async (msg, match) => {
    if (!isAdmin(msg.from.id)) return;

    const settings = await getPaymentSettings();
    settings.support = match[1].trim();

    await savePaymentSettings(settings);

    bot.sendMessage(msg.chat.id, "✅ Support contact updated.");
  });

  // ----------------------------------------------------
  // SET PAYMENT INSTRUCTIONS
  // ----------------------------------------------------

  bot.onText(/^\/setinstructions\s+(.+)$/i, async (msg, match) => {
    if (!isAdmin(msg.from.id)) return;

    const instructions = match[1].trim();

    if (/\breference\b|\bref\s*(number|no)\b/i.test(instructions)) {
      return bot.sendMessage(
        msg.chat.id,
        "Please remove reference-number wording from the payment instructions."
      );
    }

    const settings = await getPaymentSettings();
    settings.instructions = instructions;

    await savePaymentSettings(settings);

    bot.sendMessage(msg.chat.id, "✅ Payment instructions updated.");
  });

  // ----------------------------------------------------
  // CHANGE PLAN PRICE
  // ----------------------------------------------------

  bot.onText(/^\/price\s+(\d+)\s+([\d.]+)$/i, async (msg, match) => {
    if (!isAdmin(msg.from.id)) return;

    const id = Number(match[1]);
    const price = Number(match[2]);

    if (!Number.isFinite(price) || price < 0) {
      return bot.sendMessage(msg.chat.id, "Invalid price.");
    }

    const result = await pool.query(
      "UPDATE plans SET price = $1 WHERE id = $2 RETURNING *",
      [price, id]
    );

    bot.sendMessage(
      msg.chat.id,
      result.rowCount
        ? `✅ Plan ${id} price updated to ${price}.`
        : "Plan not found."
    );
  });

  // ----------------------------------------------------
  // CHANGE PLAN NAME
  // ----------------------------------------------------

  bot.onText(/^\/planname\s+(\d+)\s+(.+)$/i, async (msg, match) => {
    if (!isAdmin(msg.from.id)) return;

    const result = await pool.query(
      "UPDATE plans SET name = $1 WHERE id = $2",
      [match[2].trim(), Number(match[1])]
    );

    bot.sendMessage(
      msg.chat.id,
      result.rowCount ? "✅ Plan name updated." : "Plan not found."
    );
  });

  // ----------------------------------------------------
  // CHANGE PLAN DATA
  // ----------------------------------------------------

  bot.onText(/^\/plandata\s+(\d+)\s+(.+)$/i, async (msg, match) => {
    if (!isAdmin(msg.from.id)) return;

    const result = await pool.query(
      "UPDATE plans SET data_amount = $1 WHERE id = $2",
      [match[2].trim(), Number(match[1])]
    );

    bot.sendMessage(
      msg.chat.id,
      result.rowCount ? "✅ Plan data updated." : "Plan not found."
    );
  });

  // ----------------------------------------------------
  // CHANGE PLAN VALIDITY
  // ----------------------------------------------------

  bot.onText(/^\/planvalidity\s+(\d+)\s+(.+)$/i, async (msg, match) => {
    if (!isAdmin(msg.from.id)) return;

    const result = await pool.query(
      "UPDATE plans SET validity = $1 WHERE id = $2",
      [match[2].trim(), Number(match[1])]
    );

    bot.sendMessage(
      msg.chat.id,
      result.rowCount ? "✅ Plan validity updated." : "Plan not found."
    );
  });

  // ----------------------------------------------------
  // ACTIVATE OR DEACTIVATE PLAN
  // ----------------------------------------------------

  bot.onText(/^\/planactive\s+(\d+)\s+(on|off)$/i, async (msg, match) => {
    if (!isAdmin(msg.from.id)) return;

    const active = match[2].toLowerCase() === "on";

    const result = await pool.query(
      "UPDATE plans SET active = $1 WHERE id = $2",
      [active, Number(match[1])]
    );

    bot.sendMessage(
      msg.chat.id,
      result.rowCount
        ? `✅ Plan ${match[1]} is now ${active ? "active" : "inactive"}.`
        : "Plan not found."
    );
  });

  // ----------------------------------------------------
  // SALES SUMMARY
  // ----------------------------------------------------

  bot.onText(/^\/sales$/, async (msg) => {
    if (!isAdmin(msg.from.id)) return;

    try {
      const result = await pool.query(`
        SELECT
          COUNT(*) AS total_orders,
          COUNT(*) FILTER (WHERE status = 'activated') AS activated,
          COUNT(*) FILTER (WHERE status = 'rejected') AS rejected
        FROM orders
      `);

      const stats = result.rows[0];

      bot.sendMessage(
        msg.chat.id,
        `📊 SALES SUMMARY

Total orders: ${stats.total_orders}
Activated orders: ${stats.activated}
Rejected orders: ${stats.rejected}`
      );
    } catch (error) {
      console.error(error);
      bot.sendMessage(msg.chat.id, "Unable to retrieve sales summary.");
    }
  });
}

// ======================================================
// CUSTOMER API: GET PLANS
// ======================================================

app.get("/api/plans", async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT id, name, data_amount, validity, price, currency
      FROM plans
      WHERE active = TRUE
      ORDER BY id ASC
    `);

    res.json(result.rows);
  } catch (error) {
    console.error("Plans error:", error);
    res.status(500).json({ error: "Unable to load plans." });
  }
});

// ======================================================
// CUSTOMER API: CREATE ORDER
// ======================================================

app.post("/api/orders", async (req, res) => {
  try {
    const { phone, reference, planId } = req.body;

    if (!phone || !reference || !planId) {
      return res.status(400).json({
        error: "Phone number, customer reference and plan are required.",
      });
    }

    const cleanPhone = String(phone).trim();
    const cleanReference = String(reference).trim();

    if (!/^\+?[0-9]{7,15}$/.test(cleanPhone)) {
      return res.status(400).json({
        error: "Please enter a valid phone number.",
      });
    }

    if (!/^[0-9]{4}$/.test(cleanReference)) {
      return res.status(400).json({
        error: "Customer reference must contain exactly four digits.",
      });
    }

    const planResult = await pool.query(
      `
      SELECT *
      FROM plans
      WHERE id = $1 AND active = TRUE
      `,
      [Number(planId)]
    );

    if (!planResult.rows.length) {
      return res.status(404).json({
        error: "Selected plan is unavailable.",
      });
    }

    const plan = planResult.rows[0];
    const isFreeTrial = Number(plan.price) === 0;

    const orderId = crypto.randomUUID();

    const planSnapshot = {
      id: plan.id,
      name: plan.name,
      data_amount: plan.data_amount,
      validity: plan.validity,
      price: Number(plan.price),
      currency: plan.currency,
      is_free_trial: isFreeTrial,
    };

    let paymentSnapshot = {};
    let status = "payment_ready";

    // --------------------------------------------------
    // FREE TRIAL
    // --------------------------------------------------

    if (isFreeTrial) {
      if (!bot || !ADMIN_ID) {
        return res.status(503).json({
          error: "Free trial requests are temporarily unavailable. Please try again later.",
        });
      }

      paymentSnapshot = {
        method: "Free Trial",
        amount: 0,
        currency: plan.currency,
        plan_name: plan.name,
      };

      status = "trial_requested";

      await pool.query(
        `
        INSERT INTO orders (
          id,
          phone,
          reference,
          plan_id,
          plan_snapshot,
          payment_snapshot,
          status
        )
        VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7)
        `,
        [
          orderId,
          cleanPhone,
          cleanReference,
          plan.id,
          JSON.stringify(planSnapshot),
          JSON.stringify(paymentSnapshot),
          status,
        ]
      );

      await notifyAdmin(
        `🆓 NEW FREE TRIAL REQUEST

Order ID: ${orderId}
Phone: ${cleanPhone}
Customer reference: ${cleanReference}

Plan: ${plan.name}
Data: ${plan.data_amount}
Validity: ${plan.validity}
Amount: FREE

Review this request and manually activate the service if approved.`,
        {
          reply_markup: {
            inline_keyboard: [
              [
                {
                  text: "✅ Activate Trial",
                  callback_data: `activate_trial:${orderId}`,
                },
                {
                  text: "❌ Reject Trial",
                  callback_data: `reject_trial:${orderId}`,
                },
              ],
            ],
          },
        }
      );

      return res.status(201).json({
        id: orderId,
        status,
        is_free_trial: true,
      });
    }

    // --------------------------------------------------
    // PAID PLAN
    // --------------------------------------------------

    const settings = await getPaymentSettings();

    if (!settings.number || !settings.account_name) {
      return res.status(503).json({
        error: "Payment details are not available yet. Please try again later.",
      });
    }

    const amount =
      settings.amount_override !== null &&
      settings.amount_override !== undefined
        ? Number(settings.amount_override)
        : Number(plan.price);

    if (!Number.isFinite(amount) || amount < 0) {
      return res.status(503).json({
        error: "Payment amount is not configured correctly.",
      });
    }

    paymentSnapshot = {
      method: settings.method || "EcoCash",
      number: settings.number,
      account_name: settings.account_name,
      amount,
      currency: settings.currency || plan.currency,
      support: settings.support || "",
      instructions: settings.instructions || "",
    };

    await pool.query(
      `
      INSERT INTO orders (
        id,
        phone,
        reference,
        plan_id,
        plan_snapshot,
        payment_snapshot,
        status
      )
      VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7)
      `,
      [
        orderId,
        cleanPhone,
        cleanReference,
        plan.id,
        JSON.stringify(planSnapshot),
        JSON.stringify(paymentSnapshot),
        status,
      ]
    );

    const message = `🛒 NEW PAID ORDER

Order ID: ${orderId}
Phone: ${cleanPhone}
Customer reference: ${cleanReference}

Plan: ${plan.name}
Data: ${plan.data_amount}
Validity: ${plan.validity}

Payment amount: ${amount} ${paymentSnapshot.currency}

Status: Awaiting customer payment.`;

    await notifyAdmin(message);

    res.status(201).json({
      id: orderId,
      status,
      is_free_trial: false,
      payment: {
        method: paymentSnapshot.method,
        number: paymentSnapshot.number,
        account_name: paymentSnapshot.account_name,
        amount: paymentSnapshot.amount,
        currency: paymentSnapshot.currency,
        support: paymentSnapshot.support,
        instructions: paymentSnapshot.instructions,
      },
    });
  } catch (error) {
    console.error("Create order error:", error);

    res.status(500).json({
      error: "Unable to create your order. Please try again.",
    });
  }
});

// ======================================================
// CUSTOMER API: GET ORDER STATUS
// ======================================================

app.get("/api/orders/:id", async (req, res) => {
  try {
    const id = req.params.id;

    if (!validUuid(id)) {
      return res.status(400).json({ error: "Invalid order ID." });
    }

    const result = await pool.query(
      `
      SELECT
        id,
        status,
        payment_snapshot,
        plan_snapshot,
        CASE
          WHEN COALESCE(
            (plan_snapshot->>'is_free_trial')::boolean,
            FALSE
          )
          THEN TRUE
          ELSE FALSE
        END AS is_free_trial
      FROM orders
      WHERE id = $1
      `,
      [id]
    );

    if (!result.rows.length) {
      return res.status(404).json({ error: "Order not found." });
    }

    res.json(result.rows[0]);
  } catch (error) {
    console.error("Order status error:", error);
    res.status(500).json({ error: "Unable to retrieve order status." });
  }
});

// ======================================================
// CUSTOMER API: UPLOAD PAYMENT SCREENSHOT
// ======================================================

app.post(
  "/api/orders/:id/screenshot",
  upload.single("screenshot"),
  async (req, res) => {
    try {
      const id = req.params.id;

      if (!validUuid(id)) {
        return res.status(400).json({ error: "Invalid order ID." });
      }

      if (!req.file) {
        return res.status(400).json({
          error: "Please upload your payment screenshot.",
        });
      }

      const result = await pool.query(
        `
        SELECT id, status, phone, reference, plan_snapshot, payment_snapshot
        FROM orders
        WHERE id = $1
        `,
        [id]
      );

      if (!result.rows.length) {
        return res.status(404).json({ error: "Order not found." });
      }

      const order = result.rows[0];

      if (order.status !== "payment_ready") {
        return res.status(409).json({
          error: "This order is not awaiting a payment screenshot.",
        });
      }

      if (
        order.plan_snapshot &&
        order.plan_snapshot.is_free_trial
      ) {
        return res.status(400).json({
          error: "Free trial orders do not require payment screenshots.",
        });
      }

      await pool.query(
        `
        UPDATE orders
        SET
          receipt = $1,
          receipt_mimetype = $2,
          receipt_name = $3,
          receipt_uploaded_at = NOW(),
          status = 'payment_submitted',
          updated_at = NOW()
        WHERE id = $4
        `,
        [
          req.file.buffer,
          req.file.mimetype,
          req.file.originalname,
          id,
        ]
      );

      const plan = order.plan_snapshot || {};
      const payment = order.payment_snapshot || {};

      const caption = `🧾 PAYMENT SCREENSHOT RECEIVED

Order ID: ${id}
Phone: ${order.phone}
Customer reference: ${order.reference}

Plan: ${plan.name || ""}
Amount: ${payment.amount || 0} ${payment.currency || ""}

Please verify payment manually before approving.`;

      if (bot && ADMIN_ID) {
        await bot.sendDocument(
          ADMIN_ID,
          req.file.buffer,
          {
            caption,
          },
          {
            filename: req.file.originalname,
            contentType: req.file.mimetype,
          }
        );

        await bot.sendMessage(
          ADMIN_ID,
          `Review payment for order:\n${id}`,
          {
            reply_markup: {
              inline_keyboard: [
                [
                  {
                    text: "✅ Approve Payment",
                    callback_data: `approve:${id}`,
                  },
                  {
                    text: "❌ Reject Payment",
                    callback_data: `reject:${id}`,
                  },
                ],
              ],
            },
          }
        );
      }

      res.json({
        success: true,
        status: "payment_submitted",
        message: "Payment screenshot submitted successfully.",
      });
    } catch (error) {
      console.error("Screenshot upload error:", error);

      res.status(500).json({
        error: "Unable to upload payment screenshot.",
      });
    }
  }
);

// ======================================================
// TELEGRAM CALLBACK HANDLER
// ======================================================

if (bot) {
  bot.on("callback_query", async (query) => {
    try {
      const userId = query.from.id;
      const chat = query.message?.chat;

      if (
        !isAdmin(userId) ||
        !chat ||
        chat.type !== "private" ||
        String(chat.id) !== ADMIN_ID
      ) {
        return bot.answerCallbackQuery(query.id, {
          text: "Unauthorized.",
          show_alert: true,
        });
      }

      const [action, orderId] = String(query.data || "").split(":");

      if (!validUuid(orderId)) {
        return bot.answerCallbackQuery(query.id, {
          text: "Invalid order ID.",
          show_alert: true,
        });
      }

      // ------------------------------------------------
      // APPROVE PAID PAYMENT
      // ------------------------------------------------

      if (action === "approve") {
        const result = await pool.query(
          `
          UPDATE orders
          SET status = 'payment_approved', updated_at = NOW()
          WHERE id = $1 AND status = 'payment_submitted'
          RETURNING id
          `,
          [orderId]
        );

        if (!result.rowCount) {
          return bot.answerCallbackQuery(query.id, {
            text: "Order is no longer awaiting payment approval.",
            show_alert: true,
          });
        }

        await bot.sendMessage(
          chat.id,
          `✅ PAYMENT APPROVED

Order: ${orderId}

Now manually activate the customer's service outside this website. After activation, press the confirmation button below.`,
          {
            reply_markup: {
              inline_keyboard: [
                [
                  {
                    text: "🚀 Confirm Manual Activation",
                    callback_data: `activate:${orderId}`,
                  },
                ],
              ],
            },
          }
        );
      }

      // ------------------------------------------------
      // REJECT PAID PAYMENT
      // ------------------------------------------------

      else if (action === "reject") {
        const result = await pool.query(
          `
          UPDATE orders
          SET status = 'rejected', updated_at = NOW()
          WHERE id = $1 AND status = 'payment_submitted'
          RETURNING id
          `,
          [orderId]
        );

        if (!result.rowCount) {
          return bot.answerCallbackQuery(query.id, {
            text: "Order cannot be rejected in its current status.",
            show_alert: true,
          });
        }

        await bot.sendMessage(
          chat.id,
          `❌ Payment rejected.\nOrder: ${orderId}`
        );
      }

      // ------------------------------------------------
      // CONFIRM PAID SERVICE ACTIVATION
      // ------------------------------------------------

      else if (action === "activate") {
        const result = await pool.query(
          `
          UPDATE orders
          SET
            status = 'activated',
            activation_confirmed = TRUE,
            updated_at = NOW()
          WHERE id = $1 AND status = 'payment_approved'
          RETURNING id
          `,
          [orderId]
        );

        if (!result.rowCount) {
          return bot.answerCallbackQuery(query.id, {
            text: "Order must be payment-approved first.",
            show_alert: true,
          });
        }

        await bot.sendMessage(
          chat.id,
          `🚀 SERVICE ACTIVATION CONFIRMED

Order: ${orderId}

The website will now display the success status to the customer.`
        );
      }

      // ------------------------------------------------
      // ACTIVATE FREE TRIAL
      // ------------------------------------------------

      else if (action === "activate_trial") {
        const result = await pool.query(
          `
          UPDATE orders
          SET
            status = 'activated',
            activation_confirmed = TRUE,
            updated_at = NOW()
          WHERE id = $1
            AND status = 'trial_requested'
            AND COALESCE(
              (plan_snapshot->>'is_free_trial')::boolean,
              FALSE
            ) = TRUE
          RETURNING id
          `,
          [orderId]
        );

        if (!result.rowCount) {
          return bot.answerCallbackQuery(query.id, {
            text: "This trial request is no longer pending.",
            show_alert: true,
          });
        }

        await bot.sendMessage(
          chat.id,
          `🆓 FREE TRIAL ACTIVATED

Order: ${orderId}

You have confirmed activation. The customer's website will now display the success status.`
        );
      }

      // ------------------------------------------------
      // REJECT FREE TRIAL
      // ------------------------------------------------

      else if (action === "reject_trial") {
        const result = await pool.query(
          `
          UPDATE orders
          SET status = 'rejected', updated_at = NOW()
          WHERE id = $1
            AND status = 'trial_requested'
            AND COALESCE(
              (plan_snapshot->>'is_free_trial')::boolean,
              FALSE
            ) = TRUE
          RETURNING id
          `,
          [orderId]
        );

        if (!result.rowCount) {
          return bot.answerCallbackQuery(query.id, {
            text: "This trial request is no longer pending.",
            show_alert: true,
          });
        }

        await bot.sendMessage(
          chat.id,
          `❌ FREE TRIAL REQUEST REJECTED\nOrder: ${orderId}`
        );
      }

      else {
        return bot.answerCallbackQuery(query.id, {
          text: "Unknown action.",
          show_alert: true,
        });
      }

      await bot.answerCallbackQuery(query.id, {
        text: "Order updated successfully.",
      });
    } catch (error) {
      console.error("Telegram callback error:", error);

      try {
        await bot.answerCallbackQuery(query.id, {
          text: "An error occurred while updating the order.",
          show_alert: true,
        });
      } catch (_) {}
    }
  });
}

// ======================================================
// HEALTH CHECK
// ======================================================

app.get("/api/health", async (req, res) => {
  try {
    await pool.query("SELECT 1");

    res.json({
      status: "ok",
      database: "connected",
      telegram: bot ? "configured" : "not configured",
    });
  } catch (error) {
    res.status(500).json({
      status: "error",
      database: "disconnected",
    });
  }
});

// ======================================================
// ERROR HANDLER
// ======================================================

app.use((error, req, res, next) => {
  console.error("Application error:", error);

  if (error instanceof multer.MulterError) {
    return res.status(400).json({
      error:
        error.code === "LIMIT_FILE_SIZE"
          ? "File is too large. Maximum size is 5MB."
          : error.message,
    });
  }

  if (error.message?.includes("Only JPG")) {
    return res.status(400).json({
      error: error.message,
    });
  }

  res.status(500).json({
    error: "An unexpected server error occurred.",
  });
});

// ======================================================
// START SERVER
// ======================================================

async function startServer() {
  try {
    await initializeDatabase();

    app.listen(PORT, () => {
      console.log(`Starlink to Cell server running on port ${PORT}`);
    });
  } catch (error) {
    console.error("Server startup failed:", error);
    process.exit(1);
  }
}

startServer();

// ======================================================
// GRACEFUL SHUTDOWN
// ======================================================

async function shutdown() {
  console.log("Shutting down server...");

  try {
    if (bot) {
      await bot.stopPolling();
    }

    await pool.end();

    process.exit(0);
  } catch (error) {
    console.error("Shutdown error:", error);
    process.exit(1);
  }
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
