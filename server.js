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

if (!process.env.DATABASE_URL) {
  console.error("DATABASE_URL is missing.");
  process.exit(1);
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.PGSSL === "true"
    ? { rejectUnauthorized: false }
    : false,
  connectionTimeoutMillis: 15000,
  idleTimeoutMillis: 30000,
});

const TELEGRAM_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const ADMIN_ID = String(process.env.TELEGRAM_ADMIN_ID || "");

let bot = null;

// =====================================================
// MIDDLEWARE
// =====================================================

app.use(helmet({
  contentSecurityPolicy: false,
}));

app.use(express.json({ limit: "2mb" }));
app.use(express.urlencoded({ extended: true }));

app.use("/api/", rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 150,
  standardHeaders: "draft-7",
  legacyHeaders: false,
}));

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
  // Plans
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

  // Settings
  await pool.query(`
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value JSONB
    )
  `);

  // Orders
  await pool.query(`
    CREATE TABLE IF NOT EXISTS orders (
      id UUID PRIMARY KEY,
      phone TEXT,
      customer_phone TEXT,
      reference TEXT,
      plan_id INTEGER,
      plan_snapshot JSONB,
      payment_snapshot JSONB,
      status TEXT DEFAULT 'pending_payment',
      receipt BYTEA,
      receipt_mimetype TEXT,
      receipt_name TEXT,
      uploaded_at TIMESTAMP,
      activation_confirmed BOOLEAN DEFAULT FALSE,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // Add missing plan columns.
  const planColumns = [
    ["name", "TEXT"],
    ["data_amount", "TEXT"],
    ["validity", "TEXT"],
    ["price", "NUMERIC(12,2) DEFAULT 0"],
    ["currency", "TEXT DEFAULT 'USD'"],
    ["active", "BOOLEAN DEFAULT TRUE"],
    ["created_at", "TIMESTAMP DEFAULT CURRENT_TIMESTAMP"],
  ];

  for (const [column, definition] of planColumns) {
    await pool.query(`
      ALTER TABLE plans
      ADD COLUMN IF NOT EXISTS ${column} ${definition}
    `);
  }

  // Add missing order columns.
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

  // Synchronize legacy phone columns.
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

  // Fill legacy reference values where possible.
  await pool.query(`
    UPDATE orders
    SET reference = '0000'
    WHERE reference IS NULL
  `);

  // Old records may not contain customer phone information.
  // They are retained without blocking new orders.
  await pool.query(`
    ALTER TABLE orders
    ALTER COLUMN customer_phone DROP NOT NULL
  `);

  await pool.query(`
    ALTER TABLE orders
    ALTER COLUMN phone DROP NOT NULL
  `);

  await pool.query(`
    ALTER TABLE orders
    ALTER COLUMN reference DROP NOT NULL
  `);

  // Keep timestamps available for old records.
  await pool.query(`
    UPDATE orders
    SET created_at = CURRENT_TIMESTAMP
    WHERE created_at IS NULL
  `);

  await pool.query(`
    UPDATE orders
    SET updated_at = CURRENT_TIMESTAMP
    WHERE updated_at IS NULL
  `);

  // Settings migration.
  await pool.query(`
    ALTER TABLE settings
    ADD COLUMN IF NOT EXISTS value JSONB
  `);

  // Seed plans only when the table is empty.
  const countResult = await pool.query(
    "SELECT COUNT(*) FROM plans"
  );

  if (Number(countResult.rows[0].count) === 0) {
    for (const plan of DEFAULT_PLANS) {
      await pool.query(
        `INSERT INTO plans
          (name, data_amount, validity, price, currency, active)
         VALUES ($1, $2, $3, $4, $5, $6)`,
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
// GENERAL HELPERS
// =====================================================

function isAdmin(msg) {
  return Boolean(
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

function validPhone(value) {
  return /^\+?[0-9]{7,15}$/.test(value);
}

// =====================================================
// COMPATIBLE ORDER INSERT
// =====================================================

// This checks the real database columns before inserting.
// It supports older versions of the orders table.

async function insertOrder(order) {
  const schemaResult = await pool.query(`
    SELECT
      column_name,
      is_nullable,
      column_default,
      data_type,
      is_generated
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'orders'
    ORDER BY ordinal_position
  `);

  const columns = schemaResult.rows;

  const valuesByName = {
    id: order.id,
    phone: order.phone,
    customer_phone: order.phone,
    mobile: order.phone,
    phone_number: order.phone,
    customer_mobile: order.phone,
    ecocash_number: order.phone,

    reference: order.reference,
    reference_number: order.reference,
    ref_number: order.reference,
    payment_reference: order.reference,

    plan_id: order.planId,
    plan_snapshot: JSON.stringify(order.planSnapshot),
    payment_snapshot: JSON.stringify({}),
    status: order.status,
    activation_confirmed: false,
    created_at: new Date(),
    updated_at: new Date(),
  };

  const insertColumns = [];
  const placeholders = [];
  const parameters = [];

  for (const column of columns) {
    const name = column.column_name;

    if (column.is_generated === "ALWAYS") {
      continue;
    }

    if (
      Object.prototype.hasOwnProperty.call(valuesByName, name)
    ) {
      insertColumns.push(`"${name}"`);
      parameters.push(valuesByName[name]);
      placeholders.push(`$${parameters.length}`);
    }
  }

  if (!insertColumns.includes('"id"')) {
    throw new Error("The orders table does not contain an id column.");
  }

  const sql = `
    INSERT INTO orders (${insertColumns.join(", ")})
    VALUES (${placeholders.join(", ")})
    RETURNING *
  `;

  const result = await pool.query(sql, parameters);

  return result.rows[0];
}

// =====================================================
// TELEGRAM ORDER NOTIFICATIONS
// =====================================================

async function notifyAdminAboutOrder(order, isFree = false) {
  const plan = order.plan_snapshot || {};

  const message = [
    isFree ? "🆓 NEW FREE TRIAL ORDER" : "🛒 NEW CUSTOMER ORDER",
    "",
    `Order ID: ${order.id}`,
    `Plan: ${plan.name || "Unknown"}`,
    `Data: ${plan.data_amount || "Unknown"}`,
    `Validity: ${plan.validity || "Unknown"}`,
    `Price: ${plan.currency || "USD"} ${Number(plan.price || 0).toFixed(2)}`,
    `EcoCash phone: ${order.customer_phone || order.phone}`,
    `Reference: ${order.reference}`,
    "",
    isFree
      ? "Please review and activate this free trial."
      : "Please manually process and activate this order.",
  ].join("\n");

  const keyboard = {
    inline_keyboard: [
      [
        {
          text: "✅ Mark Activated",
          callback_data: `activate:${order.id}`,
        },
        {
          text: "❌ Reject",
          callback_data: `reject:${order.id}`,
        },
      ],
    ],
  };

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

    await bot.sendMessage(msg.chat.id, `
🚀 STARLINK TO CELL ADMIN PANEL

ORDER COMMANDS
/pending
/orders
/sales
/order ORDER_ID

PLAN COMMANDS
/plans
/price ID AMOUNT
/planname ID NAME
/plandata ID DATA
/planvalidity ID VALIDITY
/planactive ID on
/planactive ID off

ORDER MANAGEMENT
Orders can also be activated or rejected using the buttons in each order notification.

CUSTOMER FLOW
Customers select a plan, enter their EcoCash phone number and enter their four-digit reference number.

After submitting, customers receive a success message.
`);
  });

  // PENDING ORDERS
  bot.onText(/^\/pending$|^\/orders$/i, async (msg) => {
    if (!isAdmin(msg)) return;

    try {
      const result = await pool.query(`
        SELECT id, customer_phone, phone, reference,
               plan_snapshot, status, created_at
        FROM orders
        WHERE status NOT IN ('activated', 'rejected')
        ORDER BY created_at DESC
        LIMIT 20
      `);

      if (!result.rows.length) {
        return bot.sendMessage(msg.chat.id, "No pending orders.");
      }

      for (const order of result.rows) {
        const plan = order.plan_snapshot || {};

        await bot.sendMessage(msg.chat.id, `
📦 CUSTOMER ORDER

ID: ${order.id}
Plan: ${plan.name || "Unknown"}
Phone: ${order.customer_phone || order.phone || "Unknown"}
Reference: ${order.reference || "Unknown"}
Status: ${order.status}
Created: ${order.created_at}
`);
      }
    } catch (error) {
      console.error("Pending orders error:", error);
      bot.sendMessage(msg.chat.id, "Could not retrieve orders.");
    }
  });

  // SINGLE ORDER
  bot.onText(/^\/order\s+([a-f0-9-]+)$/i, async (msg, match) => {
    if (!isAdmin(msg)) return;

    try {
      const order = await getOrder(match[1]);

      if (!order) {
        return bot.sendMessage(msg.chat.id, "Order not found.");
      }

      const plan = order.plan_snapshot || {};

      await bot.sendMessage(msg.chat.id, `
📦 ORDER DETAILS

ID: ${order.id}
Plan: ${plan.name || "Unknown"}
Data: ${plan.data_amount || "Unknown"}
Validity: ${plan.validity || "Unknown"}
Price: ${plan.currency || "USD"} ${Number(plan.price || 0).toFixed(2)}
Phone: ${order.customer_phone || order.phone || "Unknown"}
Reference: ${order.reference || "Unknown"}
Status: ${order.status}
Created: ${order.created_at}
`);
    } catch (error) {
      console.error(error);
      bot.sendMessage(msg.chat.id, "Could not retrieve order.");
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

    const amount = Number(match[2]);

    if (!Number.isFinite(amount) || amount < 0) {
      return bot.sendMessage(msg.chat.id, "Enter a valid price.");
    }

    const result = await pool.query(
      "UPDATE plans SET price = $1 WHERE id = $2",
      [amount, Number(match[1])]
    );

    bot.sendMessage(
      msg.chat.id,
      result.rowCount ? "✅ Plan price updated." : "Plan not found."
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
      result.rowCount ? "✅ Plan updated." : "Plan not found."
    );
  });

  // SALES STATISTICS
  bot.onText(/^\/sales$/, async (msg) => {
    if (!isAdmin(msg)) return;

    try {
      const result = await pool.query(`
        SELECT
          COUNT(*) AS total,
          COUNT(*) FILTER (WHERE status = 'activated') AS activated,
          COUNT(*) FILTER (WHERE status = 'rejected') AS rejected,
          COUNT(*) FILTER (
            WHERE status NOT IN ('activated', 'rejected')
          ) AS pending
        FROM orders
      `);

      const stats = result.rows[0];

      await bot.sendMessage(msg.chat.id, `
📊 ORDER STATISTICS

Total Orders: ${stats.total}
Activated: ${stats.activated}
Rejected: ${stats.rejected}
Pending: ${stats.pending}
`);
    } catch (error) {
      console.error(error);
      bot.sendMessage(msg.chat.id, "Could not retrieve statistics.");
    }
  });

  // ===================================================
  // ORDER CALLBACK BUTTONS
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

      if (action === "activate") {
        if (order.status === "rejected") {
          return bot.answerCallbackQuery(query.id, {
            text: "This order has already been rejected.",
            show_alert: true,
          });
        }

        await pool.query(`
          UPDATE orders
          SET status = 'activated',
              activation_confirmed = TRUE,
              updated_at = CURRENT_TIMESTAMP
          WHERE id = $1
        `, [orderId]);

        await bot.editMessageReplyMarkup(
          { inline_keyboard: [] },
          {
            chat_id: query.message.chat.id,
            message_id: query.message.message_id,
          }
        ).catch(() => {});

        await bot.sendMessage(
          query.message.chat.id,
          `✅ Order ${orderId} has been marked as activated.`
        );

        await bot.answerCallbackQuery(query.id, {
          text: "Order activated.",
        });

      } else if (action === "reject") {
        if (order.status === "activated") {
          return bot.answerCallbackQuery(query.id, {
            text: "This order has already been activated.",
            show_alert: true,
          });
        }

        await pool.query(`
          UPDATE orders
          SET status = 'rejected',
              activation_confirmed = FALSE,
              updated_at = CURRENT_TIMESTAMP
          WHERE id = $1
        `, [orderId]);

        await bot.editMessageReplyMarkup(
          { inline_keyboard: [] },
          {
            chat_id: query.message.chat.id,
            message_id: query.message.message_id,
          }
        ).catch(() => {});

        await bot.sendMessage(
          query.message.chat.id,
          `❌ Order ${orderId} has been rejected.`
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
    console.error("Health check error:", error);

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
    const planId = Number(req.body.planId);
    const phoneInput = req.body.phone ?? req.body.customer_phone;
    const referenceInput = req.body.reference ?? req.body.reference_number;

    if (
      !Number.isInteger(planId) ||
      planId <= 0 ||
      phoneInput === undefined ||
      referenceInput === undefined
    ) {
      return res.status(400).json({
        success: false,
        message: "Please provide a plan, phone number and reference number.",
      });
    }

    // Normalize spaces and common phone formatting characters.
    const cleanPhone = String(phoneInput)
      .trim()
      .replace(/[\s()-]/g, "");

    const cleanReference = String(referenceInput).trim();

    if (!validPhone(cleanPhone)) {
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
      [planId]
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

    const status = isFree ? "trial_pending" : "pending_payment";

    const savedOrder = await insertOrder({
      id: orderId,
      phone: cleanPhone,
      reference: cleanReference,
      planId: plan.id,
      planSnapshot,
      status,
    });

    // Send the order notification without making customer submission
    // fail if Telegram is temporarily unavailable.
    notifyAdminAboutOrder(savedOrder, isFree).catch((error) => {
      console.error("Order notification failed:", error.message);
    });

    return res.status(201).json({
      success: true,
      orderId: savedOrder.id,
      status: savedOrder.status,
      message: "Your order has been submitted successfully.",
    });

  } catch (error) {
    console.error("Create order error:", error);

    return res.status(500).json({
      success: false,
      message: "Could not create your order. Please try again.",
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
// FRONTEND FALLBACK
// =====================================================

app.get("*", (req, res, next) => {
  if (req.path.startsWith("/api/")) {
    return next();
  }

  res.sendFile(path.join(__dirname, "public", "index.html"));
});

// =====================================================
// ERROR HANDLER
// =====================================================

app.use((error, req, res, next) => {
  console.error("Application error:", error);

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

    initializeTelegramBot();

    app.listen(PORT, () => {
      console.log(`Starlink to Cell server running on port ${PORT}`);
    });

  } catch (error) {
    console.error("Server startup failed:", error);
    process.exit(1);
  }
}

startServer();

// =====================================================
// GRACEFUL SHUTDOWN
// =====================================================

async function shutdown() {
  console.log("Shutting down Starlink to Cell...");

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
```
