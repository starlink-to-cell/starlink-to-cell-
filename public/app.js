"use strict";

const API_BASE = "";
const STORAGE_KEY = "stc_current_order";
const MAX_RECEIPT_SIZE = 5 * 1024 * 1024;

let availablePlans = [];
let selectedPlan = null;
let currentOrderId = null;
let currentPaymentSettings = null;
let statusTimer = null;
let isVerifyingCode = false;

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

  const boxes = Array.from(container.querySelectorAll("input"));

  boxes.forEach((box, index) => {
    box.addEventListener("input", () => {
      box.value = box.value.replace(/\D/g, "").slice(-1);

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

      if (event.key === "ArrowLeft" && index > 0) {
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

      const nextEmpty = boxes.find((item) => !item.value);

      if (nextEmpty) {
        nextEmpty.focus();
      } else {
        boxes[3].focus();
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

        card.append(name, badge, data, validity, price, button);
      } else {
        price.textContent = formatMoney(
          getPlanPrice(plan),
          getPlanCurrency(plan)
        );

        button.textContent = "Choose Plan";

        card.append(name, data, validity, price, button);
      }

      button.addEventListener("click", () => choosePlan(plan));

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

  $("selected-plan-summary").textContent =
    `${getPlanName(plan)} | ${getPlanData(plan)} | ` +
    `${getPlanValidity(plan)} | ` +
    (free
      ? "FREE TRIAL"
      : formatMoney(getPlanPrice(plan), getPlanCurrency(plan)));

  $("customer-phone").value = "";
  clearReferenceBoxes();

  $("phone-label").textContent = free
    ? "Your Contact Phone Number"
    : "EcoCash Phone Number";

  $("phone-help").textContent = free
    ? "Enter your phone number so our team can identify your request."
    : "Enter the phone number associated with your EcoCash account.";

  $("submit-order").textContent = free
    ? "Activate Free Trial"
    : "Continue to Payment";

  clearError("order-error");

  showView("details-view");

  const boxes = $("reference-boxes").querySelectorAll("input");
  if (boxes.length) boxes[0].focus();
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
  const reference = getReferenceValue();
  const button = $("submit-order");
  const free = isFreeTrial(selectedPlan);

  clearError("order-error");

  if (!phone) {
    showError("order-error", "Please enter your contact phone number.");
    return;
  }

  if (!/^[0-9]{4}$/.test(reference)) {
    showError("order-error", "Please enter all four reference digits.");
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

    const orderId =
      result.id ||
      result.orderId ||
      result.order?.id;

    if (!orderId) {
      throw new Error("The server did not return an order ID.");
    }

    currentOrderId = orderId;

    localStorage.setItem(STORAGE_KEY, currentOrderId);

    currentPaymentSettings =
      result.payment_snapshot ||
      result.paymentSnapshot ||
      result.payment ||
      null;

    if (free && result.status === "trial_requested") {
      showView("trial-view");
    } else if (result.status === "payment_ready") {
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
    button.textContent = free
      ? "Activate Free Trial"
      : "Continue to Payment";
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

  $("admin-payment-instructions").textContent =
    settings.instructions || "";

  $("payment-plan-name").textContent =
    settings.plan_name ||
    settings.planName ||
    (selectedPlan ? getPlanName(selectedPlan) : "Selected Plan");

  showView("payment-view");
}

/* ---------------------------
   UPLOAD PAYMENT SCREENSHOT
---------------------------- */

$("receipt-form").addEventListener("submit", async (event) => {
  event.preventDefault();

  clearError("receipt-error");

  if (!currentOrderId) {
    showError(
      "receipt-error",
      "Your order could not be found. Please start again."
    );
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
    showError(
      "receipt-error",
      "Only JPG, PNG or PDF files are accepted."
    );
    return;
  }

  if (file.size > MAX_RECEIPT_SIZE) {
    showError(
      "receipt-error",
      "Your file is too large. Maximum size is 5 MB."
    );
    return;
  }

  const button = $("submit-receipt");
  button.disabled = true;
  button.textContent = "Uploading Screenshot...";

  try {
    const formData = new FormData();
    formData.append("receipt", file);

    await apiRequest(
      `/api/orders/${encodeURIComponent(currentOrderId)}/screenshot`,
      {
        method: "POST",
        body: formData
      }
    );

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
   ACTIVATION CODE INPUT
---------------------------- */

function setupActivationCodeInput() {
  const input = $("activation-code");
  if (!input) return;

  input.addEventListener("input", () => {
    input.value = input.value.replace(/\D/g, "").slice(0, 8);
    clearError("activation-code-error");
    clearError("activation-code-success");
  });

  input.addEventListener("paste", (event) => {
    event.preventDefault();

    const pasted = event.clipboardData
      .getData("text")
      .replace(/\D/g, "")
      .slice(0, 8);

    input.value = pasted;

    clearError("activation-code-error");
    clearError("activation-code-success");
  });
}

/* ---------------------------
   VERIFY ACTIVATION CODE
---------------------------- */

$("activation-code-form").addEventListener("submit", async (event) => {
  event.preventDefault();

  if (isVerifyingCode) return;

  clearError("activation-code-error");
  clearError("activation-code-success");

  if (!currentOrderId) {
    showError(
      "activation-code-error",
      "Your order could not be found. Please refresh the page."
    );
    return;
  }

  const input = $("activation-code");
  const button = $("verify-activation-code");
  const code = input.value.trim();

  if (!/^[0-9]{8}$/.test(code)) {
    showError(
      "activation-code-error",
      "Please enter the complete 8-digit activation code."
    );
    input.focus();
    return;
  }

  isVerifyingCode = true;

  button.disabled = true;
  button.textContent = "Verifying Code...";

  try {
    const result = await apiRequest(
      `/api/orders/${encodeURIComponent(currentOrderId)}/verify-code`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ code })
      }
    );

    if (
      result.status === "activated" ||
      result.success === true
    ) {
      clearError("activation-code-error");

      showError(
        "activation-code-success",
        "Activation code verified successfully. Your service is activated!"
      );

      $("activation-code-success").classList.remove("error");

      stopStatusPolling();

      await handleOrderStatus(
        "activated",
        result
      );

    } else {
      throw new Error(
        result.message || "The activation code could not be verified."
      );
    }

  } catch (error) {
    showError("activation-code-error", error.message);

    input.value = "";
    input.focus();

  } finally {
    isVerifyingCode = false;

    button.disabled = false;
    button.textContent = "Verify Activation Code";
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

    const orderData = result.order || result;

    if (
      result.payment_snapshot ||
      result.paymentSnapshot ||
      orderData.payment_snapshot ||
      orderData.paymentSnapshot
    ) {
      currentPaymentSettings =
        result.payment_snapshot ||
        result.paymentSnapshot ||
        orderData.payment_snapshot ||
        orderData.paymentSnapshot;
    }

    await handleOrderStatus(
      result.status || orderData.status,
      {
        ...orderData,
        ...result
      }
    );

  } catch (error) {
    console.error("Could not refresh order status:", error);
  }
}

/* ---------------------------
   HANDLE ORDER STATUS
---------------------------- */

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

    case "trial_requested":
      showView("trial-view");
      break;

    case "payment_submitted":
      showView("review-view");
      break;

    case "payment_approved":
    case "awaiting_activation":
      $("activation-view").querySelector(".eyebrow").textContent =
        "ORDER APPROVED";

      $("activation-view").querySelector("h2").textContent =
        "Preparing Your Service";

      $("activation-view").querySelector(".status-message").textContent =
        "Your order has been approved. Our team is preparing your internal activation code.";

      showView("activation-view");
      break;

    case "awaiting_code":
      clearError("activation-code-error");
      clearError("activation-code-success");

      if ($("activation-code")) {
        $("activation-code").value = "";
      }

      showView("code-entry-view");

      break;

    case "activated":
      stopStatusPolling();

      $("success-order-id").textContent =
        currentOrderId || "";

      if (orderData.is_free_trial || orderData.trial) {
        $("success-heading").textContent =
          "Free Trial Activated!";

        $("success-message").textContent =
          "Your free trial has been successfully activated. Thank you for choosing Starlink to Cell.";
      } else {
        $("success-heading").textContent =
          "Payment & Activation Confirmed!";

        $("success-message").textContent =
          "Your order has been successfully activated. Thank you for choosing Starlink to Cell.";
      }

      showView("success-view");

      break;

    case "rejected":
      stopStatusPolling();

      $("rejected-heading").textContent =
        "Order Could Not Be Approved";

      $("rejected-message").textContent =
        "Your request could not be approved. Please contact support for assistance.";

      $("rejected-support").textContent =
        currentPaymentSettings?.support_contact ||
        "Please contact customer support.";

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
   NAVIGATION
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
  setupReferenceBoxes();
  setupActivationCodeInput();

  await loadPlans();
  await restoreExistingOrder();
}

document.addEventListener("DOMContentLoaded", startWebsite);
