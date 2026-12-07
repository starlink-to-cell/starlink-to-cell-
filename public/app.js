```javascript
"use strict";

const API_BASE = "";
const STORAGE_KEY = "stc_current_order";
const MAX_RECEIPT_SIZE = 5 * 1024 * 1024;

let availablePlans = [];
let selectedPlan = null;
let currentOrderId = null;
let currentPaymentSettings = null;
let statusTimer = null;
let isSubmittingCode = false;

const $ = (id) => document.getElementById(id);

/* ---------------------------
   VIEW MANAGEMENT
---------------------------- */

function showView(viewId) {
    const views = [
        "plans-view",
        "details-view",
        "processing-view",
        "payment-view",
        "review-view",
        "trial-view",
        "activation-view",
        "code-entry-view",
        "success-view",
        "rejected-view"
    ];

    views.forEach((id) => {
        const element = $(id);
        if (element) element.classList.add("hidden");
    });

    const selectedView = $(viewId);

    if (selectedView) {
        selectedView.classList.remove("hidden");
    }

    window.scrollTo({
        top: 0,
        behavior: "smooth"
    });
}

function showError(elementId, message) {
    const element = $(elementId);

    if (!element) return;

    element.textContent = message;
    element.classList.remove("hidden");
}

function clearError(elementId) {
    const element = $(elementId);

    if (!element) return;

    element.textContent = "";
    element.classList.add("hidden");
}

function formatMoney(amount, currency) {
    const value = Number(amount);

    if (!Number.isFinite(value)) {
        return `${currency || ""} ${amount ?? ""}`.trim();
    }

    return `${currency || "USD"} ${value.toFixed(2)}`;
}

function getPlanName(plan) {
    return plan.name || plan.plan_name || "Data Plan";
}

function getPlanData(plan) {
    return plan.data_size || plan.data_amount || plan.data || "";
}

function getPlanValidity(plan) {
    const days =
        plan.validity_days ||
        plan.duration_days ||
        plan.days;

    if (days) return `${days} days`;

    return plan.validity || plan.duration || "";
}

function getPlanPrice(plan) {
    return Number(plan.price ?? plan.amount ?? 0);
}

function getPlanCurrency(plan) {
    return plan.currency || "USD";
}

function isFreeTrial(plan) {
    return getPlanPrice(plan) === 0;
}

/* ---------------------------
   API REQUEST
---------------------------- */

async function apiRequest(url, options = {}) {
    const response = await fetch(`${API_BASE}${url}`, options);

    let data = {};

    try {
        data = await response.json();
    } catch {
        data = {};
    }

    if (!response.ok) {
        throw new Error(
            data.error ||
            data.message ||
            `Request failed (${response.status})`
        );
    }

    return data;
}

/* ---------------------------
   FOUR-DIGIT REFERENCE INPUT
---------------------------- */

function setupReferenceBoxes() {
    const container = $("reference-boxes");

    if (!container) return;

    const boxes = Array.from(
        container.querySelectorAll("input")
    );

    boxes.forEach((box, index) => {

        box.addEventListener("input", () => {

            box.value = box.value
                .replace(/\D/g, "")
                .slice(-1);

            if (box.value && index < boxes.length - 1) {
                boxes[index + 1].focus();
            }
        });

        box.addEventListener("keydown", (event) => {

            if (
                event.key === "Backspace" &&
                !box.value &&
                index > 0
            ) {
                boxes[index - 1].focus();
            }

            if (
                event.key === "ArrowLeft" &&
                index > 0
            ) {
                event.preventDefault();
                boxes[index - 1].focus();
            }

            if (
                event.key === "ArrowRight" &&
                index < boxes.length - 1
            ) {
                event.preventDefault();
                boxes[index + 1].focus();
            }
        });

        box.addEventListener("paste", (event) => {

            event.preventDefault();

            const pasted = event.clipboardData
                .getData("text")
                .replace(/\D/g, "")
                .slice(0, 4);

            pasted.split("").forEach((digit, digitIndex) => {
                if (boxes[digitIndex]) {
                    boxes[digitIndex].value = digit;
                }
            });

            const nextEmpty = boxes.find(
                (item) => !item.value
            );

            if (nextEmpty) {
                nextEmpty.focus();
            } else if (boxes.length) {
                boxes[boxes.length - 1].focus();
            }
        });
    });
}

function getReferenceValue() {
    const container = $("reference-boxes");

    if (!container) return "";

    return Array.from(
        container.querySelectorAll("input")
    ).map((box) => box.value).join("");
}

function clearReferenceBoxes() {
    const container = $("reference-boxes");

    if (!container) return;

    container.querySelectorAll("input").forEach((box) => {
        box.value = "";
    });
}

/* ---------------------------
   LOAD AND DISPLAY PLANS
---------------------------- */

async function loadPlans() {
    const container = $("plans-container");

    if (!container) return;

    try {

        const result = await apiRequest("/api/plans");

        availablePlans = Array.isArray(result)
            ? result
            : result.plans || [];

        container.innerHTML = "";

        if (availablePlans.length === 0) {

            container.innerHTML =
                '<div class="panel center">No plans are currently available. Please check again later.</div>';

            return;
        }

        availablePlans.forEach((plan) => {

            const card = document.createElement("div");
            card.className = "plan-card";

            const name = document.createElement("h3");
            name.textContent = getPlanName(plan);

            const data = document.createElement("div");
            data.className = "plan-data";
            data.textContent =
                getPlanData(plan) || getPlanName(plan);

            const validity = document.createElement("div");
            validity.className = "plan-detail";

            validity.textContent =
                `Validity: ${getPlanValidity(plan) || "As specified"}`;

            const price = document.createElement("div");
            price.className = "plan-price";

            const button = document.createElement("button");
            button.type = "button";

            if (isFreeTrial(plan)) {

                const badge = document.createElement("div");
                badge.className = "free-badge";
                badge.textContent = "FREE TRIAL";

                price.textContent = "FREE";
                button.textContent = "Activate Free Trial";

                card.append(
                    name,
                    badge,
                    data,
                    validity,
                    price,
                    button
                );

            } else {

                price.textContent = formatMoney(
                    getPlanPrice(plan),
                    getPlanCurrency(plan)
                );

                button.textContent = "Choose Plan";

                card.append(
                    name,
                    data,
                    validity,
                    price,
                    button
                );
            }

            button.addEventListener("click", () => {
                choosePlan(plan);
            });

            container.appendChild(card);
        });

    } catch (error) {

        container.innerHTML = "";
        showError("plans-error", error.message);
    }
}

/* ---------------------------
   SELECT PLAN
---------------------------- */

function choosePlan(plan) {

    selectedPlan = plan;

    const free = isFreeTrial(plan);

    const summary = $("selected-plan-summary");

    if (summary) {
        summary.textContent =
            `${getPlanName(plan)} | ${getPlanData(plan)} | ` +
            `${getPlanValidity(plan)} | ` +
            (
                free
                    ? "FREE TRIAL"
                    : formatMoney(
                        getPlanPrice(plan),
                        getPlanCurrency(plan)
                    )
            );
    }

    if ($("customer-phone")) {
        $("customer-phone").value = "";
    }

    clearReferenceBoxes();

    if ($("phone-label")) {
        $("phone-label").textContent = free
            ? "Your Contact Phone Number"
            : "EcoCash Phone Number";
    }

    if ($("phone-help")) {
        $("phone-help").textContent = free
            ? "Enter your phone number so our team can identify your request."
            : "Enter the phone number associated with your EcoCash account.";
    }

    if ($("submit-order")) {
        $("submit-order").textContent = free
            ? "Activate Free Trial"
            : "Continue";
    }

    clearError("order-error");

    showView("details-view");

    const container = $("reference-boxes");

    if (container) {
        const boxes = container.querySelectorAll("input");

        if (boxes.length) {
            boxes[0].focus();
        }
    }
}

/* ---------------------------
   CREATE CUSTOMER ORDER
---------------------------- */

const orderForm = $("order-form");

if (orderForm) {

    orderForm.addEventListener("submit", async (event) => {

        event.preventDefault();

        if (!selectedPlan) {
            showError(
                "order-error",
                "Please select a plan first."
            );
            return;
        }

        const phone = $("customer-phone")?.value.trim() || "";
        const reference = getReferenceValue();

        const button = $("submit-order");

        clearError("order-error");

        if (!phone) {
            showError(
                "order-error",
                "Please enter your contact phone number."
            );
            return;
        }

        if (!/^[0-9]{4}$/.test(reference)) {
            showError(
                "order-error",
                "Please enter all four reference digits."
            );
            return;
        }

        if (button) {
            button.disabled = true;
            button.textContent = "Creating Order...";
        }

        showView("processing-view");

        try {

            const result = await apiRequest("/api/orders", {
                method: "POST",

                headers: {
                    "Content-Type": "application/json"
                },

                body: JSON.stringify({
                    phone,
                    reference,
                    planId: selectedPlan.id
                })
            });

            const orderId =
                result.id ||
                result.orderId ||
                result.order?.id;

            if (!orderId) {
                throw new Error(
                    "The server did not return an order ID."
                );
            }

            currentOrderId = orderId;

            localStorage.setItem(
                STORAGE_KEY,
                currentOrderId
            );

            currentPaymentSettings = null;

            await handleOrderStatus(
                result.status || "preparing_order",
                result
            );

            startStatusPolling();

        } catch (error) {

            showView("details-view");

            showError(
                "order-error",
                error.message
            );

        } finally {

            if (button) {
                button.disabled = false;

                button.textContent =
                    isFreeTrial(selectedPlan)
                        ? "Activate Free Trial"
                        : "Continue";
            }
        }
    });
}

/* ---------------------------
   SIX-DIGIT ACTIVATION INPUT
---------------------------- */

function setupActivationCodeInput() {

    const input = $("activation-code");

    if (!input) return;

    input.setAttribute("maxlength", "6");
    input.setAttribute("minlength", "6");
    input.setAttribute("inputmode", "numeric");
    input.setAttribute("pattern", "[0-9]{6}");

    input.addEventListener("input", () => {

        input.value = input.value
            .replace(/\D/g, "")
            .slice(0, 6);

        clearError("activation-code-error");
    });

    input.addEventListener("paste", (event) => {

        event.preventDefault();

        const pasted = event.clipboardData
            .getData("text")
            .replace(/\D/g, "")
            .slice(0, 6);

        input.value = pasted;

        clearError("activation-code-error");
    });
}

/* ---------------------------
   SUBMIT ACTIVATION CODE
---------------------------- */

const activationForm = $("activation-code-form");

if (activationForm) {

    activationForm.addEventListener("submit", async (event) => {

        event.preventDefault();

        if (isSubmittingCode) return;

        clearError("activation-code-error");

        if (!currentOrderId) {
            showError(
                "activation-code-error",
                "Your order could not be found. Please refresh the page."
            );
            return;
        }

        const input = $("activation-code");
        const button = $("verify-activation-code");

        if (!input) return;

        const code = input.value.trim();

        if (!/^[0-9]{6}$/.test(code)) {

            showError(
                "activation-code-error",
                "Please enter the complete six-digit activation code."
            );

            input.focus();
            return;
        }

        isSubmittingCode = true;

        if (button) {
            button.disabled = true;
            button.textContent = "Submitting Code...";
        }

        try {

            const result = await apiRequest(
                `/api/orders/${encodeURIComponent(currentOrderId)}/submit-code`,
                {
                    method: "POST",

                    headers: {
                        "Content-Type": "application/json"
                    },

                    body: JSON.stringify({
                        code: code
                    })
                }
            );

            if (
                result.status === "code_submitted" ||
                result.success === true
            ) {

                input.value = "";

                // Do not show success here.
                // The admin must approve through Telegram.

                await handleOrderStatus(
                    "code_submitted",
                    result
                );

                startStatusPolling();

            } else {

                throw new Error(
                    result.message ||
                    "Could not submit your activation code."
                );
            }

        } catch (error) {

            showError(
                "activation-code-error",
                error.message
            );

            input.value = "";
            input.focus();

        } finally {

            isSubmittingCode = false;

            if (button) {
                button.disabled = false;
                button.textContent = "Submit Activation Code";
            }
        }
    });
}

/* ---------------------------
   CHECK ORDER STATUS
---------------------------- */

async function refreshOrderStatus() {

    if (!currentOrderId) return;

    try {

        const result = await apiRequest(
            `/api/orders/${encodeURIComponent(currentOrderId)}`
        );

        const orderData = result.order || result;

        currentPaymentSettings =
            result.payment_snapshot ||
            result.paymentSnapshot ||
            orderData.payment_snapshot ||
            orderData.paymentSnapshot ||
            currentPaymentSettings;

        await handleOrderStatus(
            result.status || orderData.status,
            {
                ...orderData,
                ...result
            }
        );

    } catch (error) {

        console.error(
            "Could not refresh order status:",
            error
        );
    }
}

/* ---------------------------
   HANDLE ORDER STATUS
---------------------------- */

async function handleOrderStatus(status, orderData = {}) {

    if (!status) return;

    switch (status) {

        // CUSTOMER HAS JUST SUBMITTED AN ORDER.

        case "preparing_order":
        case "trial_pending":
        case "pending_payment":

            showView("processing-view");

            break;

        // ADMIN HAS ALLOWED CODE ENTRY.

        case "awaiting_code":

            clearError("activation-code-error");

            showView("code-entry-view");

            break;

        // CUSTOMER SUBMITTED CODE.
        // WAIT FOR ADMIN DECISION.

        case "code_submitted":

            if ($("activation-view")) {

                const eyebrow =
                    $("activation-view").querySelector(".eyebrow");

                const heading =
                    $("activation-view").querySelector("h2");

                const message =
                    $("activation-view").querySelector(".status-message");

                if (eyebrow) {
                    eyebrow.textContent = "CODE SUBMITTED";
                }

                if (heading) {
                    heading.textContent = "Verifying Your Code...";
                }

                if (message) {
                    message.textContent =
                        "Your activation code has been submitted successfully. Our team is checking it. Please wait.";
                }
            }

            showView("activation-view");

            break;

        // SUCCESS ONLY AFTER TELEGRAM ADMIN APPROVAL.

        case "activated":

            stopStatusPolling();

            if ($("success-order-id")) {
                $("success-order-id").textContent =
                    currentOrderId || "";
            }

            if ($("success-heading")) {
                $("success-heading").textContent =
                    "Activation Successful!";
            }

            if ($("success-message")) {
                $("success-message").textContent =
                    "Your activation code has been confirmed and your order is now activated. Thank you for choosing Starlink to Cell.";
            }

            showView("success-view");

            break;

        // ADMIN REJECTED THE ORDER.

        case "rejected":

            stopStatusPolling();

            if ($("rejected-heading")) {
                $("rejected-heading").textContent =
                    "Order Could Not Be Approved";
            }

            if ($("rejected-message")) {
                $("rejected-message").textContent =
                    "Your request could not be approved. Please contact support for assistance.";
            }

            if ($("rejected-support")) {
                $("rejected-support").textContent =
                    currentPaymentSettings?.support_contact ||
                    "Please contact customer support.";
            }

            showView("rejected-view");

            break;

        default:

            console.warn(
                "Unknown order status:",
                status
            );
    }
}

/* ---------------------------
   RESTORE ORDER AFTER REFRESH
---------------------------- */

async function restoreExistingOrder() {

    const savedOrderId = localStorage.getItem(STORAGE_KEY);

    if (!savedOrderId) {
        showView("plans-view");
        return;
    }

    currentOrderId = savedOrderId;

    showView("processing-view");

    await refreshOrderStatus();

    startStatusPolling();
}

/* ---------------------------
   AUTOMATIC STATUS REFRESH
---------------------------- */

function startStatusPolling() {

    stopStatusPolling();

    statusTimer = setInterval(() => {
        refreshOrderStatus();
    }, 5000);
}

function stopStatusPolling() {

    if (statusTimer) {
        clearInterval(statusTimer);
        statusTimer = null;
    }
}

/* ---------------------------
   NAVIGATION
---------------------------- */

const cancelButton = $("cancel-order");

if (cancelButton) {

    cancelButton.addEventListener("click", () => {

        selectedPlan = null;

        showView("plans-view");
    });
}

const returnPlansButton = $("return-plans");

if (returnPlansButton) {

    returnPlansButton.addEventListener("click", () => {

        stopStatusPolling();

        currentOrderId = null;
        currentPaymentSettings = null;
        selectedPlan = null;

        localStorage.removeItem(STORAGE_KEY);

        showView("plans-view");
    });
}

/* ---------------------------
   START WEBSITE
---------------------------- */

async function startWebsite() {

    setupReferenceBoxes();

    setupActivationCodeInput();

    await loadPlans();

    await restoreExistingOrder();
}

if (document.readyState === "loading") {

    document.addEventListener(
        "DOMContentLoaded",
        startWebsite
    );

} else {

    startWebsite();
}
```
