```javascript
require("dotenv").config();

const express = require("express");
const helmet = require("helmet");
const { Pool } = require("pg");
const TelegramBot = require("node-telegram-bot-api");
const rateLimit = require("express-rate-limit");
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

  await pool.query(`
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value JSONB
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS orders (
      id UUID PRIMARY KEY,
      phone TEXT,
      customer_phone TEXT NOT NULL,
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
  // DATABASE MIGRATIONS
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

  const orderColumns = [
    ["phone", "TEXT"],
    ["customer_phone", "TEXT"],
    ["reference", "TEXT"],
    ["plan_id", "INTEGER"],
    ["plan_snapshot", "JSONB"],
    ["payment_snapshot", "JSONB"],
    ["status", "TEXT DEFAULT 'pending_payment'"],
    ["receipt", "BYTEA"],
    ["receipt_mimetype", "TEXT"],
    ["receipt_name", "TEXT"],
    ["uploaded_at", "TIMESTAMP"],
    ["activation_confirmed", "BOOLEAN DEFAULT FALSE"],
    ["created_at", "TIMESTAMP DEFAULT CURRENT_TIMESTAMP"],
    ["updated_at", "TIMESTAMP DEFAULT CURRENT_TIMESTAMP"],
  ];

  for (const [column, definition] of orderColumns) {
    await pool.query(`
      ALTER TABLE orders
      ADD COLUMN IF NOT EXISTS ${column} ${definition}
    `);
  }

  // Synchronize old and new phone columns.
  await pool.query(`
    UPDATE orders
    SET customer_phone = phone
    WHERE customer_phone IS NULL
      AND phone IS NOT NULL
  `);

  await pool.query(`
    UPDATE orders
    SET phone = customer_phone
    WHERE phone IS NULL
      AND customer_phone IS NOT NULL
  `);

  // Existing legacy rows without phone data.
  // Keep them intact while allowing new orders.
  await pool.query(`
    UPDATE orders
    SET customer_phone = 'UNKNOWN'
    WHERE customer_phone IS NULL
  `);

  await pool.query(`
    ALTER TABLE orders
    ALTER COLUMN customer_phone SET NOT NULL
  `);

  await pool.query(`
    ALTER TABLE settings
    ADD COLUMN IF NOT EXISTS value JSONB
  `);

  // Seed plans only if none exist.
  const result = await pool.query(
    "SELECT COUNT(*) FROM plans"
  );

  if (Number(result.rows[0].count) === 0) {
    for (const plan of DEFAULT_PLANS) {
      await pool.query(
        `
        INSERT INTO plans (
          name,
          data_amount,
          validity,
          price,
          currency,
          active
        )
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
    console.log("Telegram notification skipped:", message);
    return;
  }

  try {
    await bot.sendMessage(ADMIN_ID, message, options);
  } catch (error) {
    console.error("Telegram notification error:", error.message);
  }
}

async function getOrder(orderId) {
  const result = await pool.query(
    "SELECT * FROM orders WHERE id = $1",
    [orderId]
  );

  return result.rows[0] || null;
}

// =====================================================
// ORDER NOTIFICATION
// =====================================================

async function notifyAdminAboutOrder(order, isFree = false) {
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
    `Customer phone: ${order.customer_phone}`,
    `Customer reference: ${order.reference}`,
    "",
    isFree
      ? "Manually process and activate this trial."
      : "New order received. Awaiting manual processing and activation.",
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
// TELEGRAM BOT
// =====================================================

function initializeTelegramBot() {
  if (!TELEGRAM_TOKEN || !ADMIN_ID) {
    console.log("Telegram bot configuration missing.");
    return;
  }

  bot = new TelegramBot(TELEGRAM_TOKEN, {
    polling: true,
  });

  bot.on("polling_error", (error) => {
    console.error("Telegram polling error:", error.message);
  });

  bot.on("error", (error) => {
    console.error("Telegram error:", error.message);
  });

  console.log("Telegram bot initialized.");

  // START
  bot.onText(/^\/start$/, async (msg) => {
    if (!isAdmin(msg)) return;

    await bot.sendMessage(
      msg.chat.id,
      `
🚀 STARLINK TO CELL ADMIN

Available commands:

/pending
/plans
/sales

/price ID AMOUNT
/planname ID NAME
/plandata ID DATA
/planvalidity ID DAYS
/planactive ID on
/planactive ID off

Free trial activation is managed through the order notification buttons.

Customer orders are submitted directly.
Payment screenshot uploads are disabled.
`
    );
  });

  // PENDING ORDERS
  bot.onText(/^\/pending$/, async (msg) => {
    if (!isAdmin(msg)) return;

    try {
      const result = await pool.query(`
        SELECT id, customer_phone, reference,
               plan_snapshot, status, created_at
        FROM orders
        WHERE status IN (
          'pending_payment',
          'trial_pending',
          'payment_submitted',
          'payment_approved'
        )
        ORDER BY created_at DESC
        LIMIT 20
      `);

      if (!result.rows.length) {
        return bot.sendMessage(
          msg.chat.id,
          "No pending orders."
        );
      }

      for (const order of result.rows) {
        const plan = order.plan_snapshot || {};

        await bot.sendMessage(
          msg.chat.id,
          `
📦 CUSTOMER ORDER

ID: ${order.id}
Plan: ${plan.name || "Unknown"}
Phone: ${order.customer_phone}
Reference: ${order.reference}
Status: ${order.status}
`
        );
      }
    } catch (error) {
      console.error(error);
      bot.sendMessage(msg.chat.id, "Could not retrieve orders.");
    }
  });

  // PLANS
  bot.onText(/^\/plans$/, async (msg) => {
    if (!isAdmin(msg)) return;

    try {
      const result = await pool.query(
        "SELECT * FROM plans ORDER BY id ASC"
      );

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

  // CHANGE PRICE
  bot.onText(/^\/price\s+(\d+)\s+([\d.]+)$/i, async (msg, match) => {
    if (!isAdmin(msg)) return;

    const result = await pool.query(
      "UPDATE plans SET price = $1 WHERE id = $2",
      [Number(match[2]), Number(match[1])]
    );

    bot.sendMessage(
      msg.chat.id,
      result.rowCount
        ? "✅ Plan price updated."
        : "Plan not found."
    );
  });

  // CHANGE NAME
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

  // CHANGE DATA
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

  // CHANGE VALIDITY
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

  // ACTIVATE / DEACTIVATE PLAN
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
        ? `✅ Plan ${match[1]} updated.`
        : "Plan not found."
    );
  });

  // SALES STATISTICS
  bot.onText(/^\/sales$/, async (msg) => {
    if (!isAdmin(msg)) return;

    try {
      const result = await pool.query(`
        SELECT
          COUNT(*) AS total,
          COUNT(*) FILTER (
            WHERE status = 'activated'
          ) AS activated,
          COUNT(*) FILTER (
            WHERE status = 'rejected'
          ) AS rejected,
          COUNT(*) FILTER (
            WHERE status IN (
              'pending_payment',
              'trial_pending',
              'payment_submitted',
              'payment_approved'
            )
          ) AS pending
        FROM orders
      `);

      const stats = result.rows[0];

      await bot.sendMessage(
        msg.chat.id,
        `
📊 ORDER STATISTICS

Total Orders: ${stats.total}
Activated: ${stats.activated}
Rejected: ${stats.rejected}
Pending: ${stats.pending}
`
      );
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

      if (action === "activate_trial") {
        if (order.status !== "trial_pending") {
          return bot.answerCallbackQuery(query.id, {
            text: "This request is no longer pending.",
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
          `🎉 Free trial ${orderId} activated.`
        );

        await bot.answerCallbackQuery(query.id, {
          text: "Activation confirmed.",
        });
      } else if (
        action === "reject_trial" ||
        action === "reject"
      ) {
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
          `❌ Order ${orderId} rejected.`
        );

        await bot.answerCallbackQuery(query.id, {
          text: "Order rejected.",
        });
      }
    } catch (error) {
      console.error("Telegram callback error:", error);

      try {
        await bot.answerCallbackQuery(query.id, {
          text: "An error occurred.",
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
// API: GET PLANS
// =====================================================

app.get("/api/plans", async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT id, name, data_amount, validity, price, currency
      FROM plans
      WHERE active = TRUE
      ORDER BY id ASC
    `);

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
        message: "Please provide a plan, phone number and reference number.",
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
        message: "Reference number must contain exactly four digits.",
      });
    }

    const planResult = await pool.query(
      "SELECT * FROM plans WHERE id = $1 AND active = TRUE",
      [Number(planId)]
    );

    if (!planResult.rows.length) {
      return res.status(404).json({
        success: false,
        message: "Selected plan is unavailable.",
      });
    }

    const plan = planResult.rows[0];

    const orderId = crypto.randomUUID();

    const isFree = Number(plan.price) === 0;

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
        customer_phone,
        reference,
        plan_id,
        plan_snapshot,
        payment_snapshot,
        status
      )
      VALUES (
        $1,
        $2,
        $3,
        $4,
        $5,
        $6::jsonb,
        $7::jsonb,
        $8
      )
      RETURNING id, status
      `,
      [
        orderId,
        cleanPhone,
        cleanPhone,
        cleanReference,
        plan.id,
        JSON.stringify(planSnapshot),
        JSON.stringify({}),
        status,
      ]
    );

    const order = {
      id: result.rows[0].id,
      phone: cleanPhone,
      customer_phone: cleanPhone,
      reference: cleanReference,
      plan_snapshot: planSnapshot,
      status,
    };

    await notifyAdminAboutOrder(order, isFree);

    return res.status(201).json({
      success: true,
      orderId,
      status,
      message: "Your order has been submitted successfully.",
    });

  } catch (error) {
    console.error("Create order error:", error);

    return res.status(500).json({
      success: false,
      message: "Could not create your order.",
    });
  }
});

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
      console.log(
        `Starlink to Cell server running on port ${PORT}`
      );
    });

    initializeTelegramBot();

  } catch (error) {
    console.error("Server startup failed:", error);
    process.exit(1);
  }
}

startServer();
```
