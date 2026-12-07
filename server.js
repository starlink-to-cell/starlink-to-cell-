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
app.set("trust proxy", 1);
const PORT = process.env.PORT || 10000;

if (!process.env.DATABASE_URL) {
    console.error("DATABASE_URL is missing.");
    process.exit(1);
}

const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: process.env.PGSSL === "true"
        ? { rejectUnauthorized: false }
        : false
});

const TELEGRAM_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const ADMIN_ID = String(process.env.TELEGRAM_ADMIN_ID || "");

let bot = null;

// =====================================================
// MIDDLEWARE
// =====================================================

app.use(helmet({
    contentSecurityPolicy: false
}));

app.use(express.json({ limit: "2mb" }));
app.use(express.urlencoded({ extended: true }));

app.use("/api/", rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 150,
    standardHeaders: "draft-7",
    legacyHeaders: false
}));

app.use(express.static(path.join(__dirname, "public")));

const activationLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    message: {
        success: false,
        message: "Too many attempts. Please try again later."
    }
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
        active: true
    },
    {
        name: "15GB",
        data_amount: "15GB",
        validity: "7 days",
        price: 0.99,
        currency: "USD",
        active: true
    },
    {
        name: "35GB",
        data_amount: "35GB",
        validity: "14 days",
        price: 1.99,
        currency: "USD",
        active: true
    },
    {
        name: "50GB",
        data_amount: "50GB",
        validity: "21 days",
        price: 2.99,
        currency: "USD",
        active: true
    },
    {
        name: "Monthly Unlimited",
        data_amount: "Unlimited",
        validity: "30 days",
        price: 3.99,
        currency: "USD",
        active: true
    }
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
            customer_phone TEXT,
            reference TEXT,
            plan_id INTEGER,
            plan_snapshot JSONB,
            payment_snapshot JSONB,
            status TEXT DEFAULT 'preparing_order',
            receipt BYTEA,
            receipt_mimetype TEXT,
            receipt_name TEXT,
            uploaded_at TIMESTAMP,
            activation_confirmed BOOLEAN DEFAULT FALSE,
            activation_code TEXT,
            activation_code_hash TEXT,
            activation_code_expires_at TIMESTAMP,
            activation_attempts INTEGER DEFAULT 0,
            activation_locked_until TIMESTAMP,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
    `);

    // Plan migrations.

    const planColumns = [
        ["name", "TEXT"],
        ["data_amount", "TEXT"],
        ["validity", "TEXT"],
        ["price", "NUMERIC(12,2) DEFAULT 0"],
        ["currency", "TEXT DEFAULT 'USD'"],
        ["active", "BOOLEAN DEFAULT TRUE"],
        ["created_at", "TIMESTAMP DEFAULT CURRENT_TIMESTAMP"]
    ];

    for (const [name, type] of planColumns) {
        await pool.query(
            `ALTER TABLE plans ADD COLUMN IF NOT EXISTS "${name}" ${type}`
        );
    }

    // Order migrations.

    const orderColumns = [
        ["phone", "TEXT"],
        ["customer_phone", "TEXT"],
        ["reference", "TEXT"],
        ["plan_id", "INTEGER"],
        ["plan_snapshot", "JSONB"],
        ["payment_snapshot", "JSONB"],
        ["status", "TEXT DEFAULT 'preparing_order'"],
        ["receipt", "BYTEA"],
        ["receipt_mimetype", "TEXT"],
        ["receipt_name", "TEXT"],
        ["uploaded_at", "TIMESTAMP"],
        ["activation_confirmed", "BOOLEAN DEFAULT FALSE"],
        ["activation_code", "TEXT"],
        ["activation_code_hash", "TEXT"],
        ["activation_code_expires_at", "TIMESTAMP"],
        ["activation_attempts", "INTEGER DEFAULT 0"],
        ["activation_locked_until", "TIMESTAMP"],
        ["created_at", "TIMESTAMP DEFAULT CURRENT_TIMESTAMP"],
        ["updated_at", "TIMESTAMP DEFAULT CURRENT_TIMESTAMP"]
    ];

    for (const [name, type] of orderColumns) {
        await pool.query(
            `ALTER TABLE orders ADD COLUMN IF NOT EXISTS "${name}" ${type}`
        );
    }

    // Synchronize legacy phone columns.

    await pool.query(`
        UPDATE orders
        SET customer_phone = phone
        WHERE customer_phone IS NULL AND phone IS NOT NULL
    `);

    await pool.query(`
        UPDATE orders
        SET phone = customer_phone
        WHERE phone IS NULL AND customer_phone IS NOT NULL
    `);

    // Remove legacy NOT NULL restrictions.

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

    // Initialize missing defaults.

    await pool.query(`
        UPDATE orders
        SET activation_attempts = 0
        WHERE activation_attempts IS NULL
    `);

    await pool.query(`
        UPDATE orders
        SET activation_confirmed = FALSE
        WHERE activation_confirmed IS NULL
    `);

    // Seed plans if none exist.

    const count = await pool.query(
        "SELECT COUNT(*) FROM plans"
    );

    if (Number(count.rows[0].count) === 0) {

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
                    plan.active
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
        console.error("Telegram is not configured.");
        return false;
    }

    try {

        await bot.sendMessage(
            ADMIN_ID,
            message,
            options
        );

        return true;

    } catch (error) {

        console.error("Telegram notification error:", error.message);

        return false;
    }
}

async function getOrder(orderId) {

    if (!/^[0-9a-f-]{36}$/i.test(String(orderId))) {
        return null;
    }

    const result = await pool.query(
        "SELECT * FROM orders WHERE id = $1",
        [orderId]
    );

    return result.rows[0] || null;
}

function getPlanSnapshot(order) {
    return order.plan_snapshot || {};
}

function getCustomerPhone(order) {
    return order.customer_phone || order.phone || "Unknown";
}

// =====================================================
// DATABASE-COMPATIBLE ORDER INSERT
// =====================================================

async function insertOrder(data) {

    const schema = await pool.query(`
        SELECT column_name, data_type, is_nullable,
               column_default, is_generated
        FROM information_schema.columns
        WHERE table_schema = 'public'
        AND table_name = 'orders'
        ORDER BY ordinal_position
    `);

    const values = {
        id: data.id,

        phone: data.phone,
        customer_phone: data.phone,
        phone_number: data.phone,
        mobile: data.phone,
        customer_mobile: data.phone,
        ecocash_number: data.phone,

        reference: data.reference,
        reference_number: data.reference,
        ref_number: data.reference,
        payment_reference: data.reference,

        plan_id: data.planId,
        plan_snapshot: JSON.stringify(data.planSnapshot),
        payment_snapshot: JSON.stringify({}),
        status: data.status,

        activation_confirmed: false,
        activation_code: null,
        activation_attempts: 0,

        created_at: new Date(),
        updated_at: new Date()
    };

    const columns = [];
    const placeholders = [];
    const parameters = [];

    for (const column of schema.rows) {

        const name = column.column_name;

        if (column.is_generated === "ALWAYS") {
            continue;
        }

        if (Object.prototype.hasOwnProperty.call(values, name)) {

            columns.push('"' + name + '"');
            parameters.push(values[name]);
            placeholders.push("$" + parameters.length);

        } else if (
            column.is_nullable === "NO" &&
            !column.column_default
        ) {

            let fallback = null;

            switch (column.data_type) {

                case "text":
                case "character varying":
                case "character":
                    fallback = "";
                    break;

                case "integer":
                case "bigint":
                case "smallint":
                case "numeric":
                case "real":
                case "double precision":
                    fallback = 0;
                    break;

                case "boolean":
                    fallback = false;
                    break;

                case "json":
                case "jsonb":
                    fallback = JSON.stringify({});
                    break;

                case "timestamp without time zone":
                case "timestamp with time zone":
                case "date":
                    fallback = new Date();
                    break;

                case "uuid":
                    fallback = crypto.randomUUID();
                    break;

                default:
                    throw new Error(
                        "Unsupported required database column: " + name
                    );
            }

            columns.push('"' + name + '"');
            parameters.push(fallback);
            placeholders.push("$" + parameters.length);
        }
    }

    if (!columns.includes('"id"')) {
        throw new Error("Orders table is missing its id column.");
    }

    const sql =
        `INSERT INTO orders (${columns.join(", ")})
         VALUES (${placeholders.join(", ")})
         RETURNING *`;

    const result = await pool.query(sql, parameters);

    return result.rows[0];
}

// =====================================================
// TELEGRAM: NEW ORDER
// =====================================================

async function notifyAdminAboutOrder(order) {

    const plan = getPlanSnapshot(order);

    const message = [
        "🛒 NEW CUSTOMER ORDER",
        "",
        "Order ID:",
        order.id,
        "",
        "Plan: " + (plan.name || "Unknown"),
        "Data: " + (plan.data_amount || "Unknown"),
        "Validity: " + (plan.validity || "Unknown"),
        "Price: " + (plan.currency || "USD") + " " +
            Number(plan.price || 0).toFixed(2),
        "",
        "Customer phone:",
        getCustomerPhone(order),
        "",
        "Customer reference:",
        order.reference || "Unknown",
        "",
        "Status: PREPARING YOUR ORDER",
        "",
        "Review this order before allowing code entry."
    ].join("\n");

    const keyboard = {
        inline_keyboard: [
            [
                {
                    text: "✅ Allow Code Entry",
                    callback_data: "allowcode:" + order.id
                },
                {
                    text: "❌ Reject",
                    callback_data: "reject:" + order.id
                }
            ]
        ]
    };

    return sendAdminMessage(message, {
        reply_markup: keyboard
    });
}

// =====================================================
// TELEGRAM BOT INITIALIZATION
// =====================================================

function initializeTelegramBot() {

    if (!TELEGRAM_TOKEN || !ADMIN_ID) {
        console.log("Telegram configuration missing.");
        return;
    }

    bot = new TelegramBot(TELEGRAM_TOKEN, {
        polling: true
    });

    bot.on("polling_error", error => {
        console.error("Telegram polling error:", error.message);
    });

    bot.on("error", error => {
        console.error("Telegram error:", error.message);
    });

    console.log("Telegram bot initialized.");

    // -------------------------------------------------
    // START COMMAND
    // -------------------------------------------------

    bot.onText(/^\/start$/, async msg => {

        if (!isAdmin(msg)) return;

        await bot.sendMessage(
            msg.chat.id,

            "🚀 STARLINK TO CELL ADMIN\n\n" +

            "ORDER COMMANDS\n" +
            "/pending\n" +
            "/sales\n" +
            "/order ORDER_ID\n\n" +

            "PLAN COMMANDS\n" +
            "/plans\n" +
            "/price ID AMOUNT\n" +
            "/planname ID NAME\n" +
            "/plandata ID DATA\n" +
            "/planvalidity ID VALIDITY\n" +
            "/planactive ID on\n" +
            "/planactive ID off\n\n" +

            "ACTIVATION PROCESS\n" +
            "1. Receive a new order.\n" +
            "2. Click Allow Code Entry.\n" +
            "3. Send the customer a six-digit code by SMS.\n" +
            "4. Customer enters the code on the website.\n" +
            "5. Check the submitted code here.\n" +
            "6. Click Mark Order Activated if correct.\n" +
            "7. Click Wrong Code if incorrect."
        );
    });

    // -------------------------------------------------
    // PENDING ORDERS
    // -------------------------------------------------

    bot.onText(/^\/pending$/, async msg => {

        if (!isAdmin(msg)) return;

        try {

            const result = await pool.query(`
                SELECT *
                FROM orders
                WHERE status NOT IN ('activated', 'rejected')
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

                const plan = getPlanSnapshot(order);

                await bot.sendMessage(
                    msg.chat.id,

                    "📦 CUSTOMER ORDER\n\n" +
                    "ID: " + order.id + "\n" +
                    "Plan: " + (plan.name || "Unknown") + "\n" +
                    "Phone: " + getCustomerPhone(order) + "\n" +
                    "Reference: " + (order.reference || "") + "\n" +
                    "Status: " + order.status
                );
            }

        } catch (error) {

            console.error(error);

            bot.sendMessage(
                msg.chat.id,
                "Could not retrieve orders."
            );
        }
    });

    // -------------------------------------------------
    // SINGLE ORDER
    // -------------------------------------------------

    bot.onText(/^\/order\s+([a-f0-9-]+)$/i, async (msg, match) => {

        if (!isAdmin(msg)) return;

        try {

            const order = await getOrder(match[1]);

            if (!order) {
                return bot.sendMessage(
                    msg.chat.id,
                    "Order not found."
                );
            }

            const plan = getPlanSnapshot(order);

            await bot.sendMessage(
                msg.chat.id,

                "📦 ORDER DETAILS\n\n" +
                "ID: " + order.id + "\n" +
                "Plan: " + (plan.name || "Unknown") + "\n" +
                "Phone: " + getCustomerPhone(order) + "\n" +
                "Reference: " + (order.reference || "") + "\n" +
                "Status: " + order.status
            );

        } catch (error) {

            console.error(error);

            bot.sendMessage(
                msg.chat.id,
                "Could not retrieve order."
            );
        }
    });

    // -------------------------------------------------
    // LIST PLANS
    // -------------------------------------------------

    bot.onText(/^\/plans$/, async msg => {

        if (!isAdmin(msg)) return;

        try {

            const result = await pool.query(
                "SELECT * FROM plans ORDER BY id ASC"
            );

            let message = "📋 AVAILABLE PLANS\n\n";

            for (const plan of result.rows) {

                message +=
                    "ID: " + plan.id + "\n" +
                    "Name: " + plan.name + "\n" +
                    "Data: " + plan.data_amount + "\n" +
                    "Validity: " + plan.validity + "\n" +
                    "Price: " + plan.currency + " " +
                    Number(plan.price).toFixed(2) + "\n" +
                    "Status: " +
                    (plan.active ? "Active" : "Inactive") +
                    "\n\n";
            }

            await bot.sendMessage(msg.chat.id, message);

        } catch (error) {

            console.error(error);

            bot.sendMessage(
                msg.chat.id,
                "Could not retrieve plans."
            );
        }
    });

    // -------------------------------------------------
    // CHANGE PLAN PRICE
    // -------------------------------------------------

    bot.onText(/^\/price\s+(\d+)\s+([\d.]+)$/i, async (msg, match) => {

        if (!isAdmin(msg)) return;

        const price = Number(match[2]);

        if (!Number.isFinite(price) || price < 0) {
            return bot.sendMessage(
                msg.chat.id,
                "Enter a valid price."
            );
        }

        const result = await pool.query(
            "UPDATE plans SET price = $1 WHERE id = $2",
            [price, Number(match[1])]
        );

        bot.sendMessage(
            msg.chat.id,
            result.rowCount
                ? "✅ Price updated."
                : "Plan not found."
        );
    });

    // -------------------------------------------------
    // CHANGE PLAN NAME
    // -------------------------------------------------

    bot.onText(/^\/planname\s+(\d+)\s+(.+)$/i, async (msg, match) => {

        if (!isAdmin(msg)) return;

        const result = await pool.query(
            "UPDATE plans SET name = $1 WHERE id = $2",
            [match[2].trim(), Number(match[1])]
        );

        bot.sendMessage(
            msg.chat.id,
            result.rowCount
                ? "✅ Plan name updated."
                : "Plan not found."
        );
    });

    // -------------------------------------------------
    // CHANGE PLAN DATA
    // -------------------------------------------------

    bot.onText(/^\/plandata\s+(\d+)\s+(.+)$/i, async (msg, match) => {

        if (!isAdmin(msg)) return;

        const result = await pool.query(
            "UPDATE plans SET data_amount = $1 WHERE id = $2",
            [match[2].trim(), Number(match[1])]
        );

        bot.sendMessage(
            msg.chat.id,
            result.rowCount
                ? "✅ Plan data updated."
                : "Plan not found."
        );
    });

    // -------------------------------------------------
    // CHANGE PLAN VALIDITY
    // -------------------------------------------------

    bot.onText(/^\/planvalidity\s+(\d+)\s+(.+)$/i, async (msg, match) => {

        if (!isAdmin(msg)) return;

        const result = await pool.query(
            "UPDATE plans SET validity = $1 WHERE id = $2",
            [match[2].trim(), Number(match[1])]
        );

        bot.sendMessage(
            msg.chat.id,
            result.rowCount
                ? "✅ Validity updated."
                : "Plan not found."
        );
    });

    // -------------------------------------------------
    // ACTIVATE / DEACTIVATE PLAN
    // -------------------------------------------------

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
                ? "✅ Plan status updated."
                : "Plan not found."
        );
    });

    // -------------------------------------------------
    // SALES STATISTICS
    // -------------------------------------------------

    bot.onText(/^\/sales$/, async msg => {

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
                        WHERE status NOT IN ('activated', 'rejected')
                    ) AS pending

                FROM orders
            `);

            const stats = result.rows[0];

            await bot.sendMessage(
                msg.chat.id,

                "📊 ORDER STATISTICS\n\n" +
                "Total: " + stats.total + "\n" +
                "Activated: " + stats.activated + "\n" +
                "Rejected: " + stats.rejected + "\n" +
                "Pending: " + stats.pending
            );

        } catch (error) {

            console.error(error);

            bot.sendMessage(
                msg.chat.id,
                "Could not retrieve statistics."
            );
        }
    });

    // =================================================
    // TELEGRAM BUTTON ACTIONS
    // =================================================

    bot.on("callback_query", async query => {

        try {

            if (
                !query.from ||
                String(query.from.id) !== ADMIN_ID ||
                !query.message ||
                query.message.chat.type !== "private"
            ) {

                return bot.answerCallbackQuery(query.id, {
                    text: "Unauthorized.",
                    show_alert: true
                });
            }

            const parts = String(query.data || "").split(":");

            const action = parts[0];
            const orderId = parts[1];

            if (!orderId) {
                return bot.answerCallbackQuery(query.id, {
                    text: "Invalid order.",
                    show_alert: true
                });
            }

            let result;

            // -----------------------------------------
            // ALLOW CODE ENTRY
            // -----------------------------------------

            if (action === "allowcode") {

                result = await pool.query(`
                    UPDATE orders
                    SET status = 'awaiting_code',
                        activation_code = NULL,
                        activation_confirmed = FALSE,
                        updated_at = CURRENT_TIMESTAMP
                    WHERE id = $1
                    AND status = 'preparing_order'
                    RETURNING *
                `, [orderId]);

                if (!result.rowCount) {
                    return bot.answerCallbackQuery(query.id, {
                        text: "Order is no longer awaiting approval.",
                        show_alert: true
                    });
                }

                const order = result.rows[0];

                await bot.editMessageReplyMarkup(
                    { inline_keyboard: [] },
                    {
                        chat_id: query.message.chat.id,
                        message_id: query.message.message_id
                    }
                ).catch(() => {});

                await bot.sendMessage(
                    query.message.chat.id,

                    "✅ CODE ENTRY ALLOWED\n\n" +
                    "Order ID:\n" + orderId + "\n\n" +
                    "Customer phone:\n" + getCustomerPhone(order) +
                    "\n\n" +
                    "Send the customer their six-digit activation code by SMS.\n\n" +
                    "The customer can now enter the code on the website."
                );

                await bot.answerCallbackQuery(query.id, {
                    text: "Code entry allowed."
                });

                return;
            }

            // -----------------------------------------
            // MARK ORDER ACTIVATED
            // -----------------------------------------

            if (action === "markactivated") {

                result = await pool.query(`
                    UPDATE orders
                    SET status = 'activated',
                        activation_confirmed = TRUE,
                        activation_code = NULL,
                        activation_code_hash = NULL,
                        activation_code_expires_at = NULL,
                        activation_attempts = 0,
                        activation_locked_until = NULL,
                        updated_at = CURRENT_TIMESTAMP
                    WHERE id = $1
                    AND status = 'code_submitted'
                    RETURNING id
                `, [orderId]);

                if (!result.rowCount) {
                    return bot.answerCallbackQuery(query.id, {
                        text: "No submitted code is awaiting confirmation.",
                        show_alert: true
                    });
                }

                await bot.editMessageReplyMarkup(
                    { inline_keyboard: [] },
                    {
                        chat_id: query.message.chat.id,
                        message_id: query.message.message_id
                    }
                ).catch(() => {});

                await bot.sendMessage(
                    query.message.chat.id,

                    "🎉 ACTIVATION CONFIRMED\n\n" +
                    "Order ID:\n" + orderId + "\n\n" +
                    "The website will now display:\n" +
                    "Activation Successful!"
                );

                await bot.answerCallbackQuery(query.id, {
                    text: "Order activated successfully."
                });

                return;
            }

            // -----------------------------------------
            // WRONG CODE
            // -----------------------------------------

            if (action === "wrongcode") {

                result = await pool.query(`
                    UPDATE orders
                    SET status = 'awaiting_code',
                        activation_code = NULL,
                        activation_attempts =
                            COALESCE(activation_attempts, 0) + 1,
                        updated_at = CURRENT_TIMESTAMP
                    WHERE id = $1
                    AND status = 'code_submitted'
                    RETURNING id
                `, [orderId]);

                if (!result.rowCount) {
                    return bot.answerCallbackQuery(query.id, {
                        text: "No submitted code is awaiting review.",
                        show_alert: true
                    });
                }

                await bot.editMessageReplyMarkup(
                    { inline_keyboard: [] },
                    {
                        chat_id: query.message.chat.id,
                        message_id: query.message.message_id
                    }
                ).catch(() => {});

                await bot.sendMessage(
                    query.message.chat.id,

                    "⚠️ CODE MARKED AS INCORRECT\n\n" +
                    "Order ID:\n" + orderId + "\n\n" +
                    "The customer's website will return to the code-entry page."
                );

                await bot.answerCallbackQuery(query.id, {
                    text: "Wrong code recorded."
                });

                return;
            }

            // -----------------------------------------
            // REJECT ORDER
            // -----------------------------------------

            if (action === "reject") {

                result = await pool.query(`
                    UPDATE orders
                    SET status = 'rejected',
                        activation_confirmed = FALSE,
                        activation_code = NULL,
                        activation_code_hash = NULL,
                        activation_code_expires_at = NULL,
                        updated_at = CURRENT_TIMESTAMP
                    WHERE id = $1
                    AND status NOT IN ('activated', 'rejected')
                    RETURNING id
                `, [orderId]);

                if (!result.rowCount) {
                    return bot.answerCallbackQuery(query.id, {
                        text: "This order cannot be rejected.",
                        show_alert: true
                    });
                }

                await bot.editMessageReplyMarkup(
                    { inline_keyboard: [] },
                    {
                        chat_id: query.message.chat.id,
                        message_id: query.message.message_id
                    }
                ).catch(() => {});

                await bot.sendMessage(
                    query.message.chat.id,
                    "❌ ORDER REJECTED\n\nOrder ID:\n" + orderId
                );

                await bot.answerCallbackQuery(query.id, {
                    text: "Order rejected."
                });

                return;
            }

            await bot.answerCallbackQuery(query.id, {
                text: "Unknown action.",
                show_alert: true
            });

        } catch (error) {

            console.error("Telegram button error:", error);

            await bot.answerCallbackQuery(query.id, {
                text: "Operation failed. Please try again.",
                show_alert: true
            }).catch(() => {});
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
            telegram: bot ? "initialized" : "not configured"
        });

    } catch (error) {

        console.error(error);

        res.status(500).json({
            success: false,
            message: "Database connection failed."
        });
    }
});

// =====================================================
// API: GET PLANS
// =====================================================

app.get("/api/plans", async (req, res) => {

    try {

        const result = await pool.query(`
            SELECT id, name, data_amount, validity,
                   price, currency, active
            FROM plans
            WHERE active = TRUE
            ORDER BY id ASC
        `);

        res.json({
            success: true,
            plans: result.rows
        });

    } catch (error) {

        console.error("Get plans error:", error);

        res.status(500).json({
            success: false,
            message: "Could not load plans."
        });
    }
});

// =====================================================
// API: CREATE CUSTOMER ORDER
// =====================================================

app.post("/api/orders", async (req, res) => {

    try {

        const planId = Number(req.body.planId);

        const phoneInput =
            req.body.phone !== undefined
                ? req.body.phone
                : req.body.customer_phone;

        const referenceInput =
            req.body.reference !== undefined
                ? req.body.reference
                : req.body.reference_number;

        if (
            !Number.isInteger(planId) ||
            planId <= 0 ||
            phoneInput === undefined ||
            referenceInput === undefined
        ) {

            return res.status(400).json({
                success: false,
                message: "Please provide a plan, phone number and reference number."
            });
        }

        const phone = String(phoneInput)
            .trim()
            .replace(/[\s()-]/g, "");

        const reference = String(referenceInput).trim();

        if (!/^\+?[0-9]{7,15}$/.test(phone)) {

            return res.status(400).json({
                success: false,
                message: "Enter a valid phone number."
            });
        }

        if (!/^[0-9]{4}$/.test(reference)) {

            return res.status(400).json({
                success: false,
                message: "Reference number must contain exactly four digits."
            });
        }

        const planResult = await pool.query(
            "SELECT * FROM plans WHERE id = $1 AND active = TRUE",
            [planId]
        );

        if (!planResult.rows.length) {

            return res.status(404).json({
                success: false,
                message: "Selected plan is unavailable."
            });
        }

        const plan = planResult.rows[0];
        const orderId = crypto.randomUUID();

        const planSnapshot = {
            id: plan.id,
            name: plan.name,
            data_amount: plan.data_amount,
            validity: plan.validity,
            price: Number(plan.price),
            currency: plan.currency
        };

        const savedOrder = await insertOrder({
            id: orderId,
            phone,
            reference,
            planId: plan.id,
            planSnapshot,
            status: "preparing_order"
        });

        // Notify the administrator.

        const notified = await notifyAdminAboutOrder(savedOrder);

        if (!notified) {
            console.error(
                "Order created but Telegram notification failed:",
                orderId
            );
        }

        return res.status(201).json({
            success: true,
            id: savedOrder.id,
            orderId: savedOrder.id,
            status: savedOrder.status,

            order: {
                id: savedOrder.id,
                orderId: savedOrder.id,
                status: savedOrder.status
            },

            message: "Your order has been submitted successfully."
        });

    } catch (error) {

        console.error("Create order error:", error);

        return res.status(500).json({
            success: false,
            message: "Could not create your order. Please try again."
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
                message: "Order not found."
            });
        }

        // Never expose activation_code to the customer.

        const safeOrder = {
            id: order.id,
            status: order.status,
            plan: order.plan_snapshot,
            created_at: order.created_at,
            activation_confirmed: order.activation_confirmed
        };

        res.json({
            success: true,
            id: order.id,
            status: order.status,
            plan: order.plan_snapshot,
            created_at: order.created_at,
            activation_confirmed: order.activation_confirmed,
            order: safeOrder
        });

    } catch (error) {

        console.error("Check order error:", error);

        res.status(500).json({
            success: false,
            message: "Could not check order status."
        });
    }
});

// =====================================================
// API: CUSTOMER SUBMITS SIX-DIGIT CODE
// =====================================================

async function submitActivationCode(req, res) {

    try {

        const orderId = req.params.id;

        const code = String(
            req.body.code || req.body.activationCode || ""
        ).trim();

        if (!/^[0-9]{6}$/.test(code)) {

            return res.status(400).json({
                success: false,
                message: "Enter exactly six digits."
            });
        }

        const order = await getOrder(orderId);

        if (!order) {

            return res.status(404).json({
                success: false,
                message: "Order not found."
            });
        }

        if (order.status === "activated") {

            return res.json({
                success: true,
                status: "activated",
                message: "This order is already activated."
            });
        }

        if (order.status === "rejected") {

            return res.status(400).json({
                success: false,
                status: "rejected",
                message: "This order has been rejected."
            });
        }

        if (order.status !== "awaiting_code") {

            return res.status(400).json({
                success: false,
                status: order.status,
                message: "Your order is not ready for code entry."
            });
        }

        // Save the customer's submitted code.

        const updateResult = await pool.query(`
            UPDATE orders
            SET activation_code = $1,
                status = 'code_submitted',
                updated_at = CURRENT_TIMESTAMP
            WHERE id = $2
            AND status = 'awaiting_code'
            RETURNING id
        `, [code, orderId]);

        if (!updateResult.rowCount) {

            return res.status(409).json({
                success: false,
                message: "Your order status changed. Please refresh and try again."
            });
        }

        const plan = getPlanSnapshot(order);

        const telegramMessage = [
            "🔐 CUSTOMER ACTIVATION CODE SUBMITTED",
            "",
            "Order ID:",
            orderId,
            "",
            "Customer phone:",
            getCustomerPhone(order),
            "",
            "Plan:",
            plan.name || "Unknown",
            "",
            "SUBMITTED SIX-DIGIT CODE:",
            code,
            "",
            "Check this code against the code sent to the customer.",
            "",
            "If correct, click Mark Order Activated.",
            "If incorrect, click Wrong Code."
        ].join("\n");

        const keyboard = {
            inline_keyboard: [
                [
                    {
                        text: "✅ Mark Order Activated",
                        callback_data: "markactivated:" + orderId
                    }
                ],
                [
                    {
                        text: "⚠️ Wrong Code",
                        callback_data: "wrongcode:" + orderId
                    }
                ],
                [
                    {
                        text: "❌ Reject Order",
                        callback_data: "reject:" + orderId
                    }
                ]
            ]
        };

        const notified = await sendAdminMessage(
            telegramMessage,
            {
                reply_markup: keyboard
            }
        );

        // If Telegram delivery fails, restore code entry.
        // This prevents a customer being stuck waiting for an
        // administrator who never received the submitted code.

        if (!notified) {

            await pool.query(`
                UPDATE orders
                SET activation_code = NULL,
                    status = 'awaiting_code',
                    updated_at = CURRENT_TIMESTAMP
                WHERE id = $1
                AND status = 'code_submitted'
            `, [orderId]);

            return res.status(503).json({
                success: false,
                message: "We could not submit your code for review. Please try again."
            });
        }

        return res.json({
            success: true,
            status: "code_submitted",
            message: "Your code has been submitted. Please wait while it is checked."
        });

    } catch (error) {

        console.error("Submit activation code error:", error);

        return res.status(500).json({
            success: false,
            message: "Could not submit your code. Please try again."
        });
    }
}

// New frontend endpoint.

app.post(
    "/api/orders/:id/submit-code",
    activationLimiter,
    submitActivationCode
);

// Compatibility endpoint.

app.post(
    "/api/orders/:id/verify-code",
    activationLimiter,
    submitActivationCode
);

// =====================================================
// FRONTEND FALLBACK
// =====================================================

app.get("*", (req, res, next) => {

    if (req.path.startsWith("/api/")) {
        return next();
    }

    res.sendFile(
        path.join(__dirname, "public", "index.html")
    );
});

// =====================================================
// ERROR HANDLER
// =====================================================

app.use((error, req, res, next) => {

    console.error("Application error:", error);

    res.status(500).json({
        success: false,
        message: "Something went wrong. Please try again."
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
            console.log(
                "Starlink to Cell server running on port " + PORT
            );
        });

    } catch (error) {

        console.error("Server startup failed:", error);

        process.exit(1);
    }
}

startServer();

// =====================================================
// SHUTDOWN
// =====================================================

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
