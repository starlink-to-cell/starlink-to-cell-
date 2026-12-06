
"use strict";

/*
  STARLINK TO CELL - CUSTOMER FRONTEND

  Backend endpoints required:
  GET  /api/plans
  POST /api/orders
  GET  /api/orders/:id
  POST /api/orders/:id/screenshot

  Screenshot form field name: receipt

  Expected order statuses:
  payment_ready
  payment_submitted
  payment_approved
  awaiting_activation
  activated
  rejected
*/

const API_BASE = "";
const STORAGE_KEY = "stc_current_order";
const MAX_RECEIPT_SIZE = 5 * 1024 * 1024;

let availablePlans = [];
let selectedPlan = null;
let currentOrderId = null;
let currentPaymentSettings = null;
let statusTimer = null;

const $ = (id) => document.getElementById(id);

function showView(viewId) {
  const views = [
    "plans-view",
    "details-view",
    "processing-view",
    "payment-view",
    "review-view",
    "activation-view",
    "success-view",
    "rejected-view"
  ];

  views.forEach((id) => {
    const element = $(id);
    if (element) element.classList.add("hidden");
  });

  const selectedView = $(viewId);
  if (selectedView) selectedView.classList.remove("hidden");

  window.scrollTo({ top: 0, behavior: "smooth" });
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
  const days = plan.validity_days || plan.duration_days || plan.days;

  if (days) return `${days} days`;

  return plan.validity || plan.duration || "";
}

function getPlanPrice(plan) {
  return plan.price ?? plan.amount ?? 0;
}

function getPlanCurrency(plan) {
  return plan.currency || "USD";
}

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
   LOAD AND DISPLAY PLANS
---------------------------- */

async function loadPlans() {
  const container = $("plans-container");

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
      data.textContent = getPlanData(plan) || getPlanName(plan);

      const validity = document.createElement("div");
      validity.className = "plan-detail";
      validity.textContent = `Validity: ${getPlanValidity(plan) || "As specified"}`;

      const price = document.createElement("div");
      price.className = "plan-price";
      price.textContent = formatMoney(
        getPlanPrice(plan),
        getPlanCurrency(plan)
      );

      const button = document.createElement("button");
      button.type = "button";
      button.textContent = "Choose Plan";
      button.addEventListener("click", () => choosePlan(plan));

      card.append(name, data, validity, price, button);
      container.appendChild(card);
    });

  } catch (error) {
    container.innerHTML = "";
    showError("plans-error", error.message);
  }
}

function choosePlan(plan) {
  selectedPlan = plan;

  $("selected-plan-summary").textContent =
    `${getPlanName(plan)} | ${getPlanData(plan)} | ` +
    `${getPlanValidity(plan)} | ${formatMoney(getPlanPrice(plan), getPlanCurrency(plan))}`;

  $("customer-phone").value = "";
  $("customer-reference").value = "";

  clearError("order-error");
  showView("details-view");
}

/* ---------------------------
   CREATE CUSTOMER ORDER
---------------------------- */

$("order-form").addEventListener("submit", async (event) => {
  event.preventDefault();

  if (!selectedPlan) {
    showError("order-error", "Please select a plan first.");
    return;
  }

  const phone = $("customer-phone").value.trim();
  const reference = $("customer-reference").value.trim();
  const button = $("submit-order");

  clearError("order-error");

  if (!phone) {
    showError("order-error", "Please enter your EcoCash phone number.");
    return;
  }

  if (!/^[0-9]{4}$/.test(reference)) {
    showError("order-error", "Your customer reference must contain exactly four digits.");
    return;
  }

  button.disabled = true;
  button.textContent = "Creating Order...";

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

    if (!result.id) {
      throw new Error("The server did not return an order ID.");
    }

    currentOrderId = result.id;

    localStorage.setItem(STORAGE_KEY, currentOrderId);

    currentPaymentSettings =
      result.payment_snapshot ||
      result.paymentSnapshot ||
      result.payment ||
      null;

    if (result.status === "payment_ready") {
      if (currentPaymentSettings) {
        displayPaymentDetails(currentPaymentSettings);
      } else {
        await refreshOrderStatus();
      }
    } else {
      await handleOrderStatus(result.status, result);
    }

    startStatusPolling();

  } catch (error) {
    showView("details-view");
    showError("order-error", error.message);

  } finally {
    button.disabled = false;
    button.textContent = "Continue to Payment";
  }
});

/* ---------------------------
   DISPLAY PAYMENT DETAILS
---------------------------- */

function displayPaymentDetails(settings) {
  if (!settings) {
    showError(
      "receipt-error",
      "Payment details are not available. Please contact support."
    );
    return;
  }

  $("payment-number").textContent =
    settings.ecocash_number || "Not configured";

  $("payment-account-name").textContent =
    settings.account_name || "Not configured";

  $("payment-amount").textContent = formatMoney(
    settings.amount ?? 0,
    settings.currency || "USD"
  );

  $("payment-support").textContent =
    settings.support_contact || "Contact customer support";

  const extraInstructions = $("admin-payment-instructions");

  if (extraInstructions) {
    extraInstructions.textContent = settings.instructions || "";
  }

  const planName =
    settings.plan_name ||
    settings.planName ||
    (selectedPlan ? getPlanName(selectedPlan) : "Selected Plan");

  $("payment-plan-name").textContent = planName;

  showView("payment-view");
}

/* ---------------------------
   UPLOAD PAYMENT SCREENSHOT
---------------------------- */

$("receipt-form").addEventListener("submit", async (event) => {
  event.preventDefault();

  clearError("receipt-error");

  if (!currentOrderId) {
    showError("receipt-error", "Your order could not be found. Please start again.");
    return;
  }

  const fileInput = $("receipt-file");
  const file = fileInput.files[0];

  if (!file) {
    showError("receipt-error", "Please select your payment screenshot.");
    return;
  }

  const allowedTypes = [
    "image/jpeg",
    "image/png",
    "application/pdf"
  ];

  if (!allowedTypes.includes(file.type)) {
    showError("receipt-error", "Only JPG, PNG or PDF files are accepted.");
    return;
  }

  if (file.size > MAX_RECEIPT_SIZE) {
    showError("receipt-error", "Your file is too large. Maximum size is 5 MB.");
    return;
  }

  const button = $("submit-receipt");
  button.disabled = true;
  button.textContent = "Uploading Screenshot...";

  try {
    const formData = new FormData();
    formData.append("receipt", file);

    await apiRequest(`/api/orders/${encodeURIComponent(currentOrderId)}/screenshot`, {
      method: "POST",
      body: formData
    });

    fileInput.value = "";

    showView("review-view");
    startStatusPolling();

  } catch (error) {
    showError("receipt-error", error.message);

  } finally {
    button.disabled = false;
    button.textContent = "Submit Payment Screenshot";
  }
});

/* ---------------------------
   CHECK ORDER STATUS
---------------------------- */

async function refreshOrderStatus() {
  if (!currentOrderId) return;

  try {
    const result = await apiRequest(
      `/api/orders/${encodeURIComponent(currentOrderId)}`
    );

    if (result.payment_snapshot || result.paymentSnapshot) {
      currentPaymentSettings =
        result.payment_snapshot || result.paymentSnapshot;
    }

    await handleOrderStatus(result.status, result);

  } catch (error) {
    console.error("Could not refresh order status:", error);
  }
}

async function handleOrderStatus(status, orderData = {}) {
  if (!status) return;

  switch (status) {
    case "payment_ready": {
      const settings =
        orderData.payment_snapshot ||
        orderData.paymentSnapshot ||
        currentPaymentSettings;

      if (settings) {
        displayPaymentDetails(settings);
      } else {
        showView("processing-view");
      }
      break;
    }

    case "payment_submitted":
      showView("review-view");
      break;

    case "payment_approved":
    case "awaiting_activation":
      showView("activation-view");
      break;

    case "activated":
      stopStatusPolling();
      $("success-order-id").textContent = currentOrderId || "";
      showView("success-view");
      break;

    case "rejected":
      stopStatusPolling();

      const support =
        currentPaymentSettings?.support_contact || "Please contact customer support.";

      $("rejected-support").textContent = support;
      showView("rejected-view");
      break;

    default:
      console.warn("Unknown order status:", status);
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
  }, 10000);
}

function stopStatusPolling() {
  if (statusTimer) {
    clearInterval(statusTimer);
    statusTimer = null;
  }
}

/* ---------------------------
   NAVIGATION BUTTONS
---------------------------- */

$("cancel-order").addEventListener("click", () => {
  selectedPlan = null;
  showView("plans-view");
});

$("return-plans").addEventListener("click", () => {
  stopStatusPolling();

  currentOrderId = null;
  currentPaymentSettings = null;
  selectedPlan = null;

  localStorage.removeItem(STORAGE_KEY);

  showView("plans-view");
});

/* ---------------------------
   START WEBSITE
---------------------------- */

async function startWebsite() {
  await loadPlans();
  await restoreExistingOrder();
}

document.addEventListener("DOMContentLoaded", startWebsite);
                           
