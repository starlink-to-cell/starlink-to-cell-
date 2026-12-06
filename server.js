require("dotenv").config();

const express = require("express");
const helmet = require("helmet");
const { Pool } = require("pg");
const TelegramBot = require("node-telegram-bot-api");
const rateLimit = require("express-rate-limit");
const multer = require("multer");
const path = require("path");
const crypto = require("crypto");

// =====================================================
// CONFIGURATION
// =====================================================

const app = express();
const PORT = process.env.PORT || 10000;

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl:
    process.env.PGSSL === "true"
      ? { rejectUnauthorized: false }
      : false,
});

const TELEGRAM_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const ADMIN_ID = String(process.env.TELEGRAM_ADMIN_ID || "");

let bot = null;

// =====================================================
// MIDDLEWARE
// =====================================================

app.use(
  helmet({
    contentSecurityPolicy: false,
  })
);

app.use(express.json({ limit: "2mb" }));
app.use(express.urlencoded({ extended: true }));

app.use(
  "/api/",
  rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 150,
    standardHeaders: "draft-7",
    legacyHeaders: false,
  })
);

app.use(express.static(path.join(__dirname, "public")));

// =====================================================
// FILE UPLOAD CONFIGURATION
// =====================================================

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 5 * 1024 * 1024,
  },
  fileFilter: (req, file, cb) => {
    const allowed = [
      "image/jpeg",
      "image/png",
      "application/pdf",
    ];

    if (!allowed.includes(file.mimetype)) {
      return cb(
        new Error("Only JPG, PNG, and PDF files are allowed.")
      );
    }

    cb(null, true);
  },
});

// =====================================================
// DEFAULT PLANS
// =====================================================

const DEFAULT_PLANS = [
  {
    name: "5GB",
    data_amount: "5GB",
    validity: "2 days",
    price: 0,
    currency: "USD",
    active: true,
  },
  {
    name: "15GB",
    data_amount: "15GB",
    validity: "7 days",
    price: 0.99,
    currency: "USD",
    active: true,
  },
  {
    name: "35GB",
    data_amount: "35GB",
    validity: "14 days",
    price: 1.99,
    currency: "USD",
    active: true,
  },
  {
    name: "50GB",
    data_amount: "50GB",
    validity: "21 days",
    price: 2.99,
    currency: "USD",
    active: true,
  },
  {
    name: "Monthly Unlimited",
    data_amount: "Unlimited",
    validity: "30 days",
    price: 3.99,
    currency: "USD",
    active: true,
  },
];

// =====================================================
// DATABASE INITIALIZATION
// =====================================================

async function initializeDatabase() {
  // Plans table
  await pool.query(`
    CREATE TABLE IF NOT EXISTS plans (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      data_amount TEXT NOT NULL,
      validity TEXT NOT NULL,
      price NUMERIC(12,2) NOT NULL DEFAULT 0,
      currency TEXT NOT NULL DEFAULT 'USD',
      active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // Settings table
  await pool.query(`
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value JSONB
    )
  `);

  // Orders table
  await pool.query(`
    CREATE TABLE IF NOT EXISTS orders (
      id UUID PRIMARY KEY,
      phone TEXT NOT NULL,
      reference TEXT NOT NULL,
      plan_id INTEGER,
      plan_snapshot JSONB,
      payment_snapshot JSONB,
      status TEXT NOT NULL DEFAULT 'pending_payment',
      receipt BYTEA,
      receipt_mimetype TEXT,
      receipt_name TEXT,
      uploaded_at TIMESTAMP,
      activation_confirmed BOOLEAN DEFAULT FALSE,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // ===================================================
  // MIGRATIONS FOR EXISTING DATABASES
  // ===================================================

  await pool.query(`
    ALTER TABLE plans
    ADD COLUMN IF NOT EXISTS name TEXT
  `);

  await pool.query(`
    ALTER TABLE plans
    ADD COLUMN IF NOT EXISTS data_amount TEXT
  `);

  await pool.query(`
    ALTER TABLE plans
    ADD COLUMN IF NOT EXISTS validity TEXT
  `);

  await pool.query(`
    ALTER TABLE plans
    ADD COLUMN IF NOT EXISTS price NUMERIC(12,2) DEFAULT 0
  `);

  await pool.query(`
    ALTER TABLE plans
    ADD COLUMN IF NOT EXISTS currency TEXT DEFAULT 'USD'
  `);

  await pool.query(`
    ALTER TABLE plans
    ADD COLUMN IF NOT EXISTS active BOOLEAN DEFAULT TRUE
  `);

  await pool.query(`
    ALTER TABLE orders
    ADD COLUMN IF NOT EXISTS phone TEXT
  `);

  await pool.query(`
    ALTER TABLE orders
    ADD COLUMN IF NOT EXISTS reference TEXT
  `);

  await pool.query(`
    ALTER TABLE orders
    ADD COLUMN IF NOT EXISTS plan_id INTEGER
  `);

  await pool.query(`
    ALTER TABLE orders
    ADD COLUMN IF NOT EXISTS plan_snapshot JSONB
  `);

  await pool.query(`
    ALTER TABLE orders
    ADD COLUMN IF NOT EXISTS payment_snapshot JSONB
  `);

  await pool.query(`
    ALTER TABLE orders
    ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'pending_payment'
  `);

  await pool.query(`
    ALTER TABLE orders
    ADD COLUMN IF NOT EXISTS receipt BYTEA
  `);

  await pool.query(`
    ALTER TABLE orders
    ADD COLUMN IF NOT EXISTS receipt_mimetype TEXT
  `);

  await pool.query(`
    ALTER TABLE orders
    ADD COLUMN IF NOT EXISTS receipt_name TEXT
  `);

  await pool.query(`
    ALTER TABLE orders
    ADD COLUMN IF NOT EXISTS uploaded_at TIMESTAMP
  `);

  await pool.query(`
    ALTER TABLE orders
    ADD COLUMN IF NOT EXISTS activation_confirmed BOOLEAN DEFAULT FALSE
  `);

  await pool.query(`
    ALTER TABLE orders
    ADD COLUMN IF NOT EXISTS created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  `);

  await pool.query(`
    ALTER TABLE orders
    ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  `);

  // Ensure the settings table has the required columns.
  // Payment settings are saved without depending on updated_at.
  await pool.query(`
    ALTER TABLE settings
    ADD COLUMN IF NOT EXISTS value JSONB
  `);

  // Seed plans only if the plans table is empty.
  const result = await pool.query(
    "SELECT COUNT(*) FROM plans"
  );

  if (Number(result.rows[0].count) === 0) {
    for (const plan of DEFAULT_PLANS) {
      await pool.query(
        `
        INSERT INTO plans
        (name, data_amount, validity, price, currency, active)
        VALUES ($1, $2, $3, $4, $5, $6)
        `,
        [
          plan.name,
          plan.data_amount,
          plan.validity,
          plan.price,
          plan.currency,
          plan.active,
        ]
      );
    }
  }

  console.log("Database initialized successfully.");
}

// =====================================================
// PAYMENT SETTINGS
// =====================================================

const DEFAULT_PAYMENT_SETTINGS = {
  number: "",
  name: "",
  globalAmount: null,
  currency: "USD",
  support: "",
  instructions: "Please upload your payment confirmation screenshot after completing payment.",
};

async function getPaymentSettings() {
  const result = await pool.query(
    "SELECT value FROM settings WHERE key = 'payment'"
  );

  if (result.rows.length === 0) {
    return { ...DEFAULT_PAYMENT_SETTINGS };
  }

  return {
    ...DEFAULT_PAYMENT_SETTINGS,
    ...(result.rows[0].value || {}),
  };
}

// IMPORTANT:
// This function does NOT use updated_at.
// This fixes the existing database error.

async function savePaymentSettings(settings) {
  await pool.query(
    `
    INSERT INTO settings (key, value)
    VALUES ('payment', $1::jsonb)
    ON CONFLICT (key)
    DO UPDATE SET value = EXCLUDED.value
    `,
    [JSON.stringify(settings)]
  );
}

// =====================================================
// TELEGRAM HELPERS
// =====================================================

function isAdmin(msg) {
  return (
    msg &&
    msg.from &&
    String(msg.from.id) === ADMIN_ID &&
    msg.chat &&
    msg.chat.type === "private"
  );
}

async function sendAdminMessage(message, options = {}) {
  if (!bot || !ADMIN_ID) {
    console.log("Telegram admin notification skipped:", message);
    return;
  }

  try {
    await bot.sendMessage(ADMIN_ID, message, options);
  } catch (error) {
    console.error("Telegram notification error:", error.message);
  }
}

async function sendOrderStatus(orderId, status) {
  try {
    const result = await pool.query(
      "SELECT id, status FROM orders WHERE id = $1",
      [orderId]
    );

    return result.rows[0] || null;
  } catch (error) {
    console.error("Order status error:", error.message);
    return null;
  }
}

function formatMoney(amount, currency) {
  return `${currency} ${Number(amount).toFixed(2)}`;
}

// =====================================================
// ORDER HELPERS
// =====================================================

async function getOrder(orderId) {
  const result = await pool.query(
    "SELECT * FROM orders WHERE id = $1",
    [orderId]
  );

  return result.rows[0] || null;
}

async function notifyAdminAboutOrder(order, isFree = false) {
  if (!bot || !ADMIN_ID) return;

  const plan = order.plan_snapshot || {};

  const message = [
    isFree
      ? "🆓 NEW FREE TRIAL REQUEST"
      : "🛒 NEW CUSTOMER ORDER",
    "",
    `Order ID: ${order.id}`,
    `Plan: ${plan.name || "Unknown"}`,
    `Data: ${plan.data_amount || "Unknown"}`,
    `Validity: ${plan.validity || "Unknown"}`,
    `Customer phone: ${order.phone}`,
    `Internal customer reference: ${order.reference}`,
    "",
    isFree
      ? "Manually activate the customer's plan before confirming below."
      : "Waiting for customer payment screenshot.",
  ].join("\n");

  const keyboard = isFree
    ? {
        inline_keyboard: [
          [
            {
              text: "✅ Confirm Activation",
              callback_data: `activate_trial:${order.id}`,
            },
            {
              text: "❌ Reject",
              callback_data: `reject_trial:${order.id}`,
            },
          ],
        ],
      }
    : undefined;

  await sendAdminMessage(message, {
    reply_markup: keyboard,
  });
}

// =====================================================
// TELEGRAM BOT INITIALIZATION
// =====================================================

function initializeTelegramBot() {
  if (!TELEGRAM_TOKEN) {
    console.log("Telegram bot token not configured.");
    return;
  }

  if (!ADMIN_ID) {
    console.log("Telegram admin ID not configured.");
    return;
  }

  bot = new TelegramBot(TELEGRAM_TOKEN, {
    polling: true,
  });

  bot.on("polling_error", (error) => {
    console.error("Telegram polling error:", error.message);

    if (error.message.includes("409 Conflict")) {
      console.error(
        "Another process is using this bot token. Stop other bot instances."
      );
    }
  });

  bot.on("error", (error) => {
    console.error("Telegram bot error:", error.message);
  });

  console.log("Telegram bot initialized.");

  // ===================================================
  // /START
  // ===================================================

  bot.onText(/^\/start$/, async (msg) => {
    if (!isAdmin(msg)) return;

    const message = `
🚀 STARLINK TO CELL ADMIN PANEL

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

/price ID AMOUNT - Change plan price
/planname ID NAME - Change plan name
/plandata ID DATA - Change data amount
/planvalidity ID DAYS - Change validity
/planactive ID on - Activate a plan
/planactive ID off - Deactivate a plan

/sales - View sales and order statistics

⚠️ Payment verification and plan activation must be done manually.
`;

    await bot.sendMessage(msg.chat.id, message);
  });

  // ===================================================
  // /PENDING
  // ===================================================

  bot.onText(/^\/pending$/, async (msg) => {
    if (!isAdmin(msg)) return;

    try {
      const result = await pool.query(
        `
        SELECT id, phone, reference, plan_snapshot,
               status, created_at
        FROM orders
        WHERE status IN (
          'pending_payment',
          'payment_submitted',
          'payment_approved',
          'trial_pending'
        )
        ORDER BY created_at DESC
        LIMIT 20
        `
      );

      if (result.rows.length === 0) {
        return bot.sendMessage(
          msg.chat.id,
          "There are no pending orders."
        );
      }

      for (const order of result.rows) {
        const plan = order.plan_snapshot || {};

        const message = `
📦 ORDER

ID: ${order.id}
Plan: ${plan.name || "Unknown"}
Phone: ${order.phone}
Reference: ${order.reference}
Status: ${order.status}
`;

        await bot.sendMessage(msg.chat.id, message);
      }
    } catch (error) {
      console.error(error);
      bot.sendMessage(msg.chat.id, "Could not retrieve orders.");
    }
  });

  // ===================================================
  // /PLANS
  // ===================================================

  bot.onText(/^\/plans$/, async (msg) => {
    if (!isAdmin(msg)) return;

    try {
      const result = await pool.query(
        "SELECT * FROM plans ORDER BY id ASC"
      );

      if (result.rows.length === 0) {
        return bot.sendMessage(msg.chat.id, "No plans found.");
      }

      let message = "📋 AVAILABLE PLANS\n\n";

      for (const plan of result.rows) {
        message += `
ID: ${plan.id}
Name: ${plan.name}
Data: ${plan.data_amount}
Validity: ${plan.validity}
Price: ${plan.currency} ${Number(plan.price).toFixed(2)}
Status: ${plan.active ? "Active" : "Inactive"}

`;
      }

      await bot.sendMessage(msg.chat.id, message);
    } catch (error) {
      console.error(error);
      bot.sendMessage(msg.chat.id, "Could not retrieve plans.");
    }
  });

  // ===================================================
  // /PAYMENT
  // ===================================================

  bot.onText(/^\/payment$/, async (msg) => {
    if (!isAdmin(msg)) return;

    try {
      const settings = await getPaymentSettings();

      const amount =
        settings.globalAmount === null
          ? "Individual plan prices"
          : `${settings.currency} ${settings.globalAmount}`;

      const message = `
💳 PAYMENT SETTINGS

EcoCash Number: ${settings.number || "Not set"}
Account Name: ${settings.name || "Not set"}
Global Amount: ${amount}
Currency: ${settings.currency}
Support: ${settings.support || "Not set"}

Payment Instructions:
${settings.instructions}
`;

      await bot.sendMessage(msg.chat.id, message);
    } catch (error) {
      console.error(error);
      bot.sendMessage(msg.chat.id, "Could not load payment settings.");
    }
  });

  // ===================================================
  // PAYMENT SETTING COMMANDS
  // ===================================================

  bot.onText(/^\/setnumber\s+(.+)$/i, async (msg, match) => {
    if (!isAdmin(msg)) return;

    const settings = await getPaymentSettings();
    settings.number = match[1].trim();

    await savePaymentSettings(settings);

    bot.sendMessage(msg.chat.id, "✅ EcoCash number updated.");
  });

  bot.onText(/^\/setname\s+(.+)$/i, async (msg, match) => {
    if (!isAdmin(msg)) return;

    const settings = await getPaymentSettings();
    settings.name = match[1].trim();

    await savePaymentSettings(settings);

    bot.sendMessage(msg.chat.id, "✅ Account name updated.");
  });

  bot.onText(/^\/setamount\s+(.+)$/i, async (msg, match) => {
    if (!isAdmin(msg)) return;

    const value = match[1].trim().toLowerCase();
    const settings = await getPaymentSettings();

    if (value === "off") {
      settings.globalAmount = null;

      await savePaymentSettings(settings);

      return bot.sendMessage(
        msg.chat.id,
        "✅ Global amount disabled. Individual plan prices will be used."
      );
    }

    const amount = Number(value);

    if (!Number.isFinite(amount) || amount < 0) {
      return bot.sendMessage(
        msg.chat.id,
        "Enter a valid amount. Example: /setamount 2.50"
      );
    }

    settings.globalAmount = amount;

    await savePaymentSettings(settings);

    bot.sendMessage(
      msg.chat.id,
      `✅ Global payment amount set to ${settings.currency} ${amount.toFixed(2)}.`
    );
  });

  bot.onText(/^\/setcurrency\s+([A-Za-z]{3})$/i, async (msg, match) => {
    if (!isAdmin(msg)) return;

    const settings = await getPaymentSettings();
    settings.currency = match[1].toUpperCase();

    await savePaymentSettings(settings);

    bot.sendMessage(
      msg.chat.id,
      `✅ Currency updated to ${settings.currency}.`
    );
  });

  bot.onText(/^\/setsupport\s+(.+)$/i, async (msg, match) => {
    if (!isAdmin(msg)) return;

    const settings = await getPaymentSettings();
    settings.support = match[1].trim();

    await savePaymentSettings(settings);

    bot.sendMessage(msg.chat.id, "✅ Support contact updated.");
  });

  bot.onText(/^\/setinstructions\s+(.+)$/i, async (msg, match) => {
    if (!isAdmin(msg)) return;

    const settings = await getPaymentSettings();
    settings.instructions = match[1].trim();

    await savePaymentSettings(settings);

    bot.sendMessage(msg.chat.id, "✅ Payment instructions updated.");
  });

  // ===================================================
  // PLAN MANAGEMENT COMMANDS
  // ===================================================

  bot.onText(/^\/price\s+(\d+)\s+([\d.]+)$/i, async (msg, match) => {
    if (!isAdmin(msg)) return;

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
        ? `✅ Plan ${id} price updated.`
        : "Plan not found."
    );
  });

  bot.onText(/^\/planname\s+(\d+)\s+(.+)$/i, async (msg, match) => {
    if (!isAdmin(msg)) return;

    const result = await pool.query(
      "UPDATE plans SET name = $1 WHERE id = $2",
      [match[2].trim(), Number(match[1])]
    );

    bot.sendMessage(
      msg.chat.id,
      result.rowCount ? "✅ Plan name updated." : "Plan not found."
    );
  });

  bot.onText(/^\/plandata\s+(\d+)\s+(.+)$/i, async (msg, match) => {
    if (!isAdmin(msg)) return;

    const result = await pool.query(
      "UPDATE plans SET data_amount = $1 WHERE id = $2",
      [match[2].trim(), Number(match[1])]
    );

    bot.sendMessage(
      msg.chat.id,
      result.rowCount ? "✅ Plan data updated." : "Plan not found."
    );
  });

  bot.onText(/^\/planvalidity\s+(\d+)\s+(.+)$/i, async (msg, match) => {
    if (!isAdmin(msg)) return;

    const result = await pool.query(
      "UPDATE plans SET validity = $1 WHERE id = $2",
      [match[2].trim(), Number(match[1])]
    );

    bot.sendMessage(
      msg.chat.id,
      result.rowCount ? "✅ Plan validity updated." : "Plan not found."
    );
  });

  bot.onText(/^\/planactive\s+(\d+)\s+(on|off)$/i, async (msg, match) => {
    if (!isAdmin(msg)) return;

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

  // ===================================================
  // SALES STATISTICS
  // ===================================================

  bot.onText(/^\/sales$/, async (msg) => {
    if (!isAdmin(msg)) return;

    try {
      const result = await pool.query(`
        SELECT
          COUNT(*) AS total,
          COUNT(*) FILTER (WHERE status = 'activated') AS activated,
          COUNT(*) FILTER (WHERE status = 'rejected') AS rejected,
          COUNT(*) FILTER (
            WHERE status IN (
              'pending_payment',
              'payment_submitted',
              'payment_approved',
              'trial_pending'
            )
          ) AS pending
        FROM orders
      `);

      const stats = result.rows[0];

      const message = `
📊 ORDER STATISTICS

Total Orders: ${stats.total}
Activated: ${stats.activated}
Rejected: ${stats.rejected}
Pending: ${stats.pending}
`;

      await bot.sendMessage(msg.chat.id, message);
    } catch (error) {
      console.error(error);
      bot.sendMessage(msg.chat.id, "Could not retrieve statistics.");
    }
  });

  // ===================================================
  // TELEGRAM CALLBACKS
  // ===================================================

  bot.on("callback_query", async (query) => {
    try {
      if (
        !query.from ||
        String(query.from.id) !== ADMIN_ID ||
        query.message?.chat?.type !== "private"
      ) {
        return bot.answerCallbackQuery(query.id, {
          text: "Unauthorized.",
          show_alert: true,
        });
      }

      const [action, orderId] = query.data.split(":");

      const order = await getOrder(orderId);

      if (!order) {
        return bot.answerCallbackQuery(query.id, {
          text: "Order not found.",
          show_alert: true,
        });
      }

      // -----------------------------------------------
      // APPROVE PAYMENT
      // -----------------------------------------------

      if (action === "approve") {
        if (order.status !== "payment_submitted") {
          return bot.answerCallbackQuery(query.id, {
            text: "This order is no longer awaiting verification.",
            show_alert: true,
          });
        }

        await pool.query(
          `
          UPDATE orders
          SET status = 'payment_approved',
              updated_at = NOW()
          WHERE id = $1
          `,
          [orderId]
        );

        await bot.sendMessage(
          query.message.chat.id,
          `
✅ PAYMENT APPROVED

Order: ${orderId}

Please manually activate the customer's plan outside this system.

After activation, press the confirmation button below.
`,
          {
            reply_markup: {
              inline_keyboard: [
                [
                  {
                    text: "✅ Confirm Plan Activated",
                    callback_data: `activate:${orderId}`,
                  },
                ],
              ],
            },
          }
        );

        await bot.answerCallbackQuery(query.id, {
          text: "Payment approved.",
        });
      }

      // -----------------------------------------------
      // REJECT PAYMENT
      // -----------------------------------------------

      else if (action === "reject") {
        await pool.query(
          `
          UPDATE orders
          SET status = 'rejected',
              updated_at = NOW()
          WHERE id = $1
          `,
          [orderId]
        );

        await bot.sendMessage(
          query.message.chat.id,
          `❌ Order ${orderId} has been rejected.`
        );

        await bot.answerCallbackQuery(query.id, {
          text: "Order rejected.",
        });
      }

      // -----------------------------------------------
      // CONFIRM PAID PLAN ACTIVATION
      // -----------------------------------------------

      else if (action === "activate") {
        if (order.status !== "payment_approved") {
          return bot.answerCallbackQuery(query.id, {
            text: "Payment must be approved first.",
            show_alert: true,
          });
        }

        await pool.query(
          `
          UPDATE orders
          SET status = 'activated',
              activation_confirmed = TRUE,
              updated_at = NOW()
          WHERE id = $1
          `,
          [orderId]
        );

        await bot.sendMessage(
          query.message.chat.id,
          `🎉 Order ${orderId} marked as activated.`
        );

        await bot.answerCallbackQuery(query.id, {
          text: "Activation confirmed.",
        });
      }

      // -----------------------------------------------
      // CONFIRM FREE TRIAL ACTIVATION
      // -----------------------------------------------

      else if (action === "activate_trial") {
        if (order.status !== "trial_pending") {
          return bot.answerCallbackQuery(query.id, {
            text: "This trial request is no longer pending.",
            show_alert: true,
          });
        }

        await pool.query(
          `
          UPDATE orders
          SET status = 'activated',
              activation_confirmed = TRUE,
              updated_at = NOW()
          WHERE id = $1
          `,
          [orderId]
        );

        await bot.sendMessage(
          query.message.chat.id,
          `🎉 Free trial ${orderId} marked as activated.`
        );

        await bot.answerCallbackQuery(query.id, {
          text: "Trial activation confirmed.",
        });
      }

      // -----------------------------------------------
      // REJECT FREE TRIAL
      // -----------------------------------------------

      else if (action === "reject_trial") {
        await pool.query(
          `
          UPDATE orders
          SET status = 'rejected',
              updated_at = NOW()
          WHERE id = $1
          `,
          [orderId]
        );

        await bot.sendMessage(
          query.message.chat.id,
          `❌ Free trial ${orderId} rejected.`
        );

        await bot.answerCallbackQuery(query.id, {
          text: "Trial rejected.",
        });
      }
    } catch (error) {
      console.error("Telegram callback error:", error);

      try {
        await bot.answerCallbackQuery(query.id, {
          text: "An error occurred. Please try again.",
          show_alert: true,
        });
      } catch (_) {}
    }
  });
}

// =====================================================
// API: HEALTH CHECK
// =====================================================

app.get("/api/health", async (req, res) => {
  try {
    await pool.query("SELECT 1");

    res.json({
      success: true,
      message: "Starlink to Cell API is running.",
      database: "connected",
      telegram: bot ? "initialized" : "not configured",
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: "Database connection failed.",
    });
  }
});

// =====================================================
// API: GET ACTIVE PLANS
// =====================================================

app.get("/api/plans", async (req, res) => {
  try {
    const result = await pool.query(
      `
      SELECT id, name, data_amount, validity, price, currency
      FROM plans
      WHERE active = TRUE
      ORDER BY id ASC
      `
    );

    res.json({
      success: true,
      plans: result.rows,
    });
  } catch (error) {
    console.error("Get plans error:", error);

    res.status(500).json({
      success: false,
      message: "Could not load plans.",
    });
  }
});

// =====================================================
// API: CREATE ORDER
// =====================================================

app.post("/api/orders", async (req, res) => {
  try {
    const { planId, phone, reference } = req.body;

    if (!planId || !phone || !reference) {
      return res.status(400).json({
        success: false,
        message: "Please provide a plan, phone number and customer reference.",
      });
    }

    const cleanPhone = String(phone).trim();
    const cleanReference = String(reference).trim();

    if (!/^\+?[0-9]{7,15}$/.test(cleanPhone)) {
      return res.status(400).json({
        success: false,
        message: "Enter a valid phone number.",
      });
    }

    if (!/^[0-9]{4}$/.test(cleanReference)) {
      return res.status(400).json({
        success: false,
        message: "Customer reference must contain exactly four digits.",
      });
    }

    const planResult = await pool.query(
      "SELECT * FROM plans WHERE id = $1 AND active = TRUE",
      [Number(planId)]
    );

    if (planResult.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Selected plan is unavailable.",
      });
    }

    const plan = planResult.rows[0];
    const settings = await getPaymentSettings();

    const orderId = crypto.randomUUID();

    const isFree = Number(plan.price) === 0;

    const paymentAmount =
      settings.globalAmount === null
        ? Number(plan.price)
        : Number(settings.globalAmount);

    const paymentSnapshot = isFree
      ? {}
      : {
          number: settings.number,
          name: settings.name,
          amount: paymentAmount,
          currency: settings.currency,
          support: settings.support,
          instructions: settings.instructions,
        };

    const planSnapshot = {
      id: plan.id,
      name: plan.name,
      data_amount: plan.data_amount,
      validity: plan.validity,
      price: Number(plan.price),
      currency: plan.currency,
    };

    const status = isFree
      ? "trial_pending"
      : "pending_payment";

    const result = await pool.query(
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
      RETURNING id, status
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

    const order = {
      id: result.rows[0].id,
      phone: cleanPhone,
      reference: cleanReference,
      plan_snapshot: planSnapshot,
      status,
    };

    await notifyAdminAboutOrder(order, isFree);

    if (isFree) {
      return res.status(201).json({
        success: true,
        free: true,
        orderId,
        status: "trial_pending",
        message:
          "Your free trial request has been submitted. Please wait for confirmation.",
      });
    }

    if (!settings.number || !settings.name) {
      return res.status(400).json({
        success: false,
        message:
          "Payment details are not yet configured. Please contact support.",
      });
    }

    res.status(201).json({
      success: true,
      free: false,
      orderId,
      status: "pending_payment",
      payment: {
        number: paymentSnapshot.number,
        name: paymentSnapshot.name,
        amount: paymentSnapshot.amount,
        currency: paymentSnapshot.currency,
        support: paymentSnapshot.support,
        instructions: paymentSnapshot.instructions,
      },
      message: "Order created. Complete payment and upload your screenshot.",
    });
  } catch (error) {
    console.error("Create order error:", error);

    res.status(500).json({
      success: false,
      message: "Could not create your order.",
    });
  }
});

// =====================================================
// API: UPLOAD PAYMENT SCREENSHOT
// =====================================================

app.post(
  "/api/orders/:id/screenshot",
  upload.single("screenshot"),
  async (req, res) => {
    try {
      const orderId = req.params.id;

      if (!req.file) {
        return res.status(400).json({
          success: false,
          message: "Please select a payment screenshot.",
        });
      }

      const order = await getOrder(orderId);

      if (!order) {
        return res.status(404).json({
          success: false,
          message: "Order not found.",
        });
      }

      if (order.status !== "pending_payment") {
        return res.status(400).json({
          success: false,
          message: "This order is not awaiting a payment screenshot.",
        });
      }

      await pool.query(
        `
        UPDATE orders
        SET receipt = $1,
            receipt_mimetype = $2,
            receipt_name = $3,
            uploaded_at = NOW(),
            status = 'payment_submitted',
            updated_at = NOW()
        WHERE id = $4
        `,
        [
          req.file.buffer,
          req.file.mimetype,
          req.file.originalname,
          orderId,
        ]
      );

      // Notify administrator and send the screenshot.
      if (bot && ADMIN_ID) {
        const plan = order.plan_snapshot || {};

        const caption = `
💳 PAYMENT SCREENSHOT RECEIVED

Order ID: ${orderId}
Plan: ${plan.name || "Unknown"}
Customer Phone: ${order.phone}
Customer Reference: ${order.reference}

⚠️ Verify the payment independently before approving.
`;

        const keyboard = {
          inline_keyboard: [
            [
              {
                text: "✅ Approve Payment",
                callback_data: `approve:${orderId}`,
              },
              {
                text: "❌ Reject Payment",
                callback_data: `reject:${orderId}`,
              },
            ],
          ],
        };

        if (req.file.mimetype === "application/pdf") {
          await bot.sendDocument(
            ADMIN_ID,
            req.file.buffer,
            {
              caption,
              reply_markup: keyboard,
            },
            {
              filename: req.file.originalname,
              contentType: req.file.mimetype,
            }
          );
        } else {
          await bot.sendPhoto(
            ADMIN_ID,
            req.file.buffer,
            {
              caption,
              reply_markup: keyboard,
            },
            {
              filename: req.file.originalname,
              contentType: req.file.mimetype,
            }
          );
        }
      }

      res.json({
        success: true,
        message:
          "Payment screenshot submitted successfully. Your payment will be verified manually.",
        status: "payment_submitted",
      });
    } catch (error) {
      console.error("Screenshot upload error:", error);

      res.status(500).json({
        success: false,
        message: "Could not upload payment screenshot.",
      });
    }
  }
);

// =====================================================
// API: CHECK ORDER STATUS
// =====================================================

app.get("/api/orders/:id", async (req, res) => {
  try {
    const order = await getOrder(req.params.id);

    if (!order) {
      return res.status(404).json({
        success: false,
        message: "Order not found.",
      });
    }

    res.json({
      success: true,
      order: {
        id: order.id,
        status: order.status,
        plan: order.plan_snapshot,
        created_at: order.created_at,
        activation_confirmed: order.activation_confirmed,
      },
    });
  } catch (error) {
    console.error("Check order error:", error);

    res.status(500).json({
      success: false,
      message: "Could not check order status.",
    });
  }
});

// =====================================================
// ERROR HANDLER
// =====================================================

app.use((error, req, res, next) => {
  console.error("Application error:", error.message);

  if (error instanceof multer.MulterError) {
    return res.status(400).json({
      success: false,
      message:
        error.code === "LIMIT_FILE_SIZE"
          ? "File is too large. Maximum size is 5MB."
          : "File upload error.",
    });
  }

  if (
    error.message &&
    error.message.includes("Only JPG, PNG, and PDF")
  ) {
    return res.status(400).json({
      success: false,
      message: error.message,
    });
  }

  res.status(500).json({
    success: false,
    message: "Something went wrong. Please try again.",
  });
});

// =====================================================
// START SERVER
// =====================================================

async function startServer() {
  try {
    await initializeDatabase();

    app.listen(PORT, () => {
      console.log(`Starlink to Cell server running on port ${PORT}`);
    });

    initializeTelegramBot();
  } catch (error) {
    console.error("Server startup failed:", error);
    process.exit(1);
  }
}

startServer();
