
const API = "/api";
const ORDER_STORAGE_KEY = "stc_current_order";

let selectedPlan = null;
let currentOrder = null;
let statusTimer = null;
let polling = false;

const $ = (id) => document.getElementById(id);

function showPanel(id) {
  const panelIds = [
    "details-modal",
    "processing-panel",
    "payment-panel",
    "review-panel",
    "activation-panel",
    "success-panel"
  ];

  panelIds.forEach(panelId => {
    $(panelId).classList.add("hidden");
  });

  if (id) $(id).classList.remove("hidden");
}

function money(amount, currency) {
  return `${currency || "USD"} ${Number(amount || 0).toFixed(2)}`;
}

async function apiRequest(url, options = {}) {
  const response = await fetch(`${API}${url}`, options);
  const data = await response.json().catch(() => ({}));

  if (!response.ok) {
    throw new Error(data.error || "Something went wrong. Please try again.");
  }

  return data;
}

// LOAD DATA PLANS
async function loadPlans() {
  const grid = $("plans-grid");

  try {
    const plans = await apiRequest("/plans");

    if (!Array.isArray(plans) || plans.length === 0) {
      grid.innerHTML = '<div class="loading-card">No data plans are currently available.</div>';
      return;
    }

    grid.innerHTML = "";

    plans.forEach((plan, index) => {
      const card = document.createElement("article");
      card.className = `plan-card ${index === 2 ? "featured" : ""}`;

      const tag = document.createElement("span");
      tag.className = "plan-tag";
      tag.textContent = index === 2 ? "POPULAR PACKAGE" : "DATA PACKAGE";

      const heading = document.createElement("h3");
      heading.textContent = plan.name;

      const data = document.createElement("p");
      data.className = "plan-data";
      data.textContent = plan.data_amount || plan.name;

      const price = document.createElement("div");
      price.className = "plan-price";
      price.textContent = money(plan.price, plan.currency);

      const validity = document.createElement("p");
      validity.className = "plan-validity";
      validity.textContent = `Validity: ${plan.validity}`;

      const button = document.createElement("button");
      button.className = "plan-button";
      button.type = "button";
      button.textContent = "Choose this plan";
      button.addEventListener("click", () => openOrderForm(plan));

      card.append(tag, heading, data, price, validity, button);
      grid.appendChild(card);
    });
  } catch (error) {
    grid.innerHTML = '<div class="loading-card">Unable to load plans. Please try again later.</div>';
    $("plans-error").textContent = error.message;
  }
}

// CUSTOMER DETAILS
function openOrderForm(plan) {
  selectedPlan = plan;

  $("selected-plan").textContent =
    `${plan.name} · ${plan.validity} · ${money(plan.price, plan.currency)}`;

  $("order-error").textContent = "";
  $("order-form").reset();

  showPanel("details-modal");
}

$("order-form").addEventListener("submit", async (event) => {
  event.preventDefault();

  if (!selectedPlan) return;

  const phone = $("customer-phone").value.trim();
  const reference = $("customer-reference").value.trim();
  const button = $("order-submit");

  if (!/^[0-9]{4}$/.test(reference)) {
    $("order-error").textContent =
      "Please enter exactly four digits for your customer reference.";
    return;
  }

  if (!/^\+?[0-9\s()-]{7,20}$/.test(phone)) {
    $("order-error").textContent =
      "Please enter a valid mobile number.";
    return;
  }

  button.disabled = true;
  button.textContent = "Submitting...";

  try {
    const order = await apiRequest("/orders", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        phone,
        reference,
        planId: selectedPlan.id
      })
    });

    if (!order.id) {
      throw new Error("The server did not return an order ID.");
    }

    currentOrder = order;
    localStorage.setItem(ORDER_STORAGE_KEY, order.id);

    $("processing-order").textContent = `Order: ${order.id}`;
    $("processing-status").textContent = "Your request has been received.";

    showPanel("processing-panel");

    await refreshOrderStatus();
    startStatusPolling();

  } catch (error) {
    $("order-error").textContent = error.message;
  } finally {
    button.disabled = false;
    button.textContent = "Submit request";
  }
});

// PAYMENT DETAILS
function displayPaymentDetails(settings) {
  if (!settings) {
    $("pay-number").textContent = "Not available";
    $("pay-name").textContent = "Not available";
    $("pay-amount").textContent = "Not available";
    return;
  }

  $("pay-number").textContent = settings.ecocash_number || "Not configured";
  $("pay-name").textContent = settings.account_name || "Not configured";
  $("pay-amount").textContent =
    money(settings.amount, settings.currency);

  $("support-contact").textContent = settings.support_contact
    ? `Need help? Contact: ${settings.support_contact}`
    : "";
}

function showPaymentPage(order) {
  const settings = order.payment_snapshot;

  if (!settings) {
    $("processing-status").textContent =
      "Payment details are not yet available. Please wait.";
    showPanel("processing-panel");
    return;
  }

  displayPaymentDetails(settings);
  showPanel("payment-panel");
}

// PAYMENT SCREENSHOT UPLOAD
$("receipt-form").addEventListener("submit", async (event) => {
  event.preventDefault();

  const file = $("receipt-file").files[0];
  const button = $("receipt-submit");

  $("receipt-error").textContent = "";

  if (!file) {
    $("receipt-error").textContent = "Please select your payment screenshot.";
    return;
  }

  const allowedTypes = [
    "image/jpeg",
    "image/png",
    "application/pdf"
  ];

  if (!allowedTypes.includes(file.type)) {
    $("receipt-error").textContent =
      "Only JPG, PNG or PDF files are accepted.";
    return;
  }

  if (file.size > 5 * 1024 * 1024) {
    $("receipt-error").textContent =
      "Your file is too large. Maximum size is 5 MB.";
    return;
  }

  if (!currentOrder?.id) {
    $("receipt-error").textContent =
      "Your order could not be found. Please contact support.";
    return;
  }

  button.disabled = true;
  button.textContent = "Uploading...";

  try {
    const formData = new FormData();
    formData.append("receipt", file);

    await apiRequest(`/orders/${encodeURIComponent(currentOrder.id)}/screenshot`, {
      method: "POST",
      body: formData
    });

    $("review-order").textContent = `Order: ${currentOrder.id}`;
    showPanel("review-panel");
    startStatusPolling();

  } catch (error) {
    $("receipt-error").textContent = error.message;
  } finally {
    button.disabled = false;
    button.textContent = "Submit Screenshot";
  }
});

// CHECK ORDER STATUS
async function refreshOrderStatus() {
  if (!currentOrder?.id || polling) return;

  polling = true;

  try {
    const order = await apiRequest(
      `/orders/${encodeURIComponent(currentOrder.id)}`
    );

    currentOrder = order;

    const status = order.status;

    if (status === "payment_ready") {
      showPaymentPage(order);
    } else if (status === "payment_submitted") {
      $("review-order").textContent = `Order: ${order.id}`;
      showPanel("review-panel");
    } else if (
      status === "payment_approved" ||
      status === "awaiting_activation"
    ) {
      showPanel("activation-panel");
    } else if (status === "activated") {
      stopStatusPolling();
      localStorage.removeItem(ORDER_STORAGE_KEY);
      showPanel("success-panel");
    } else if (status === "rejected") {
      $("processing-status").textContent =
        "Your payment was not approved. Please contact customer support.";
      showPanel("processing-panel");
    } else {
      $("processing-status").textContent =
        "Your request is being processed. Please wait.";
      showPanel("processing-panel");
    }

  } catch (error) {
    console.error("Order status check failed:", error);
  } finally {
    polling = false;
  }
}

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

// RESTORE CUSTOMER'S CURRENT ORDER AFTER REOPENING
async function restoreOrder() {
  const savedOrderId = localStorage.getItem(ORDER_STORAGE_KEY);

  if (!savedOrderId) return;

  currentOrder = { id: savedOrderId };

  $("processing-order").textContent = `Order: ${savedOrderId}`;
  showPanel("processing-panel");

  await refreshOrderStatus();
  startStatusPolling();
}

// CLOSE MODALS
document.querySelectorAll("[data-close]").forEach(button => {
  button.addEventListener("click", () => {
    showPanel(null);
  });
});

document.querySelectorAll(".modal").forEach(modal => {
  modal.addEventListener("click", event => {
    if (event.target === modal) showPanel(null);
  });
});

// INITIALIZE
$("year").textContent = new Date().getFullYear();

loadPlans();
restoreOrder();
  
