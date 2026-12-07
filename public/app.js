"use strict";

// =====================================================
// STARLINK TO CELL - FRONTEND APPLICATION
// =====================================================

const API_BASE = "";
const STORAGE_KEY = "stc_current_order";
const POLL_INTERVAL = 5000;

let selectedPlan = null;
let currentOrderId = null;
let pollingTimer = null;
let pollingInProgress = false;
let activeView = null;


// =====================================================
// HTML ELEMENTS
// =====================================================

const elements = {
  plansView: document.getElementById("plans-view"),
  detailsView: document.getElementById("details-view"),
  processingView: document.getElementById("processing-view"),
  codeEntryView: document.getElementById("code-entry-view"),
  activationView: document.getElementById("activation-view"),
  successView: document.getElementById("success-view"),
  rejectedView: document.getElementById("rejected-view"),

  plansContainer: document.getElementById("plans-container"),
  plansError: document.getElementById("plans-error"),

  orderForm: document.getElementById("order-form"),
  customerPhone: document.getElementById("customer-phone"),
  referenceBoxes: document.getElementById("reference-boxes"),
  selectedPlanSummary: document.getElementById("selected-plan-summary"),
  orderError: document.getElementById("order-error"),
  submitOrder: document.getElementById("submit-order"),
  cancelOrder: document.getElementById("cancel-order"),

  activationForm: document.getElementById("activation-code-form"),
  activationCode: document.getElementById("activation-code"),
  activationCodeError: document.getElementById("activation-code-error"),
  activationCodeSuccess: document.getElementById("activation-code-success"),
  verifyActivationCode: document.getElementById("verify-activation-code"),

  successHeading: document.getElementById("success-heading"),
  successMessage: document.getElementById("success-message"),
  successOrderId: document.getElementById("success-order-id"),

  rejectedHeading: document.getElementById("rejected-heading"),
  rejectedMessage: document.getElementById("rejected-message"),
  rejectedSupport: document.getElementById("rejected-support"),

  returnPlans: document.getElementById("return-plans")
};


// =====================================================
// GENERAL HELPERS
// =====================================================

function showView(view) {
  if (!view || activeView === view) {
    return;
  }

  const views = [
    elements.plansView,
    elements.detailsView,
    elements.processingView,
    elements.codeEntryView,
    elements.activationView,
    elements.successView,
    elements.rejectedView
  ];

  views.forEach(section => {
    if (section) {
      section.classList.add("hidden");
    }
  });

  view.classList.remove("hidden");

  activeView = view;

  window.scrollTo({
    top: 0,
    behavior: "smooth"
  });
}


function showError(element, message) {
  if (!element) return;

  element.textContent = message;
  element.classList.remove("hidden");
}


function hideError(element) {
  if (!element) return;

  element.textContent = "";
  element.classList.add("hidden");
}


function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, character => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#039;"
  })[character]);
}


function formatMoney(amount, currency = "USD") {
  const value = Number(amount);

  if (!Number.isFinite(value)) {
    return "Contact administrator";
  }

  return `${currency} ${value.toFixed(2)}`;
}


async function apiRequest(url, options = {}) {
  const response = await fetch(`${API_BASE}${url}`, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      ...(options.headers || {})
    }
  });

  let data = {};

  try {
    data = await response.json();
  } catch {
    data = {};
  }

  if (!response.ok) {
    throw new Error(
      data.message ||
      data.error ||
      `Request failed (${response.status})`
    );
  }

  if (data.success === false) {
    throw new Error(
      data.message ||
      data.error ||
      "The request could not be completed."
    );
  }

  return data;
}


// =====================================================
// PLAN HELPERS
// =====================================================

function getPlanId(plan) {
  return plan.id ?? plan.plan_id ?? plan.planId;
}


function getPlanName(plan) {
  return (
    plan.name ||
    plan.plan_name ||
    plan.title ||
    "Data Plan"
  );
}


function getPlanData(plan) {
  return (
    plan.data ||
    plan.data_amount ||
    plan.amount ||
    plan.dataAmount ||
    ""
  );
}


function getPlanValidity(plan) {
  return (
    plan.validity ||
    plan.duration ||
    plan.validity_period ||
    ""
  );
}


function getPlanPrice(plan) {
  return Number(
    plan.price ??
    plan.amount ??
    plan.cost ??
    0
  );
}


function isFreePlan(plan) {
  return (
    plan.is_free === true ||
    plan.free === true ||
    Number(getPlanPrice(plan)) === 0
  );
}


function isPlanActive(plan) {
  if (plan.is_active === false) return false;
  if (plan.active === false) return false;

  return true;
}


// =====================================================
// LOAD AVAILABLE PLANS
// =====================================================

async function loadPlans() {
  if (!elements.plansContainer) return;

  elements.plansContainer.innerHTML = `
    <div class="panel center">
      <div class="loader"></div>
      Loading available plans...
    </div>
  `;

  hideError(elements.plansError);

  try {
    const data = await apiRequest("/api/plans");

    const plans = Array.isArray(data)
      ? data
      : data.plans || data.data || [];

    if (!Array.isArray(plans) || plans.length === 0) {
      elements.plansContainer.innerHTML = `
        <div class="panel center">
          <h3>No Plans Available</h3>
          <p class="muted">
            Please check again later.
          </p>
        </div>
      `;

      return;
    }

    elements.plansContainer.innerHTML = "";

    const activePlans = plans.filter(isPlanActive);

    if (activePlans.length === 0) {
      elements.plansContainer.innerHTML = `
        <div class="panel center">
          <h3>No Active Plans</h3>
          <p class="muted">
            Please check again later.
          </p>
        </div>
      `;

      return;
    }

    activePlans.forEach(plan => {
      elements.plansContainer.appendChild(
        createPlanCard(plan)
      );
    });

  } catch (error) {
    console.error("Plan loading error:", error);

    elements.plansContainer.innerHTML = `
      <div class="panel center">
        <h3>Unable to Load Plans</h3>
        <p class="muted">
          Please refresh the page and try again.
        </p>
        <button type="button" id="retry-plans">
          Try Again
        </button>
      </div>
    `;

    const retryButton = document.getElementById("retry-plans");

    if (retryButton) {
      retryButton.addEventListener("click", loadPlans);
    }

    showError(
      elements.plansError,
      error.message || "Could not load available plans."
    );
  }
}


// =====================================================
// CREATE PLAN CARD
// =====================================================

function createPlanCard(plan) {
  const card = document.createElement("div");

  card.className = "plan-card";

  const name = getPlanName(plan);
  const data = getPlanData(plan);
  const validity = getPlanValidity(plan);
  const price = getPlanPrice(plan);
  const free = isFreePlan(plan);

  const title = document.createElement("h3");
  title.textContent = name;

  const dataElement = document.createElement("div");
  dataElement.className = "plan-data";
  dataElement.textContent = data || "Data Plan";

  const validityElement = document.createElement("div");
  validityElement.className = "plan-detail";
  validityElement.textContent = validity
    ? `Validity: ${validity}`
    : "";

  const priceElement = document.createElement("div");
  priceElement.className = "plan-price";
  priceElement.textContent = free
    ? "FREE"
    : formatMoney(price, plan.currency || "USD");

  const button = document.createElement("button");
  button.type = "button";
  button.textContent = "Select Plan";

  button.addEventListener("click", () => {
    selectPlan(plan);
  });

  card.appendChild(title);
  card.appendChild(dataElement);

  if (validity) {
    card.appendChild(validityElement);
  }

  if (free) {
    const badge = document.createElement("span");
    badge.className = "free-badge";
    badge.textContent = "FREE PLAN";
    card.appendChild(badge);
  }

  card.appendChild(priceElement);
  card.appendChild(button);

  return card;
}


// =====================================================
// SELECT PLAN
// =====================================================

function selectPlan(plan) {
  selectedPlan = plan;

  if (elements.selectedPlanSummary) {
    const name = getPlanName(plan);
    const data = getPlanData(plan);
    const validity = getPlanValidity(plan);
    const price = getPlanPrice(plan);

    elements.selectedPlanSummary.textContent =
      `${name} | ${data} | ${validity} | ${
        isFreePlan(plan)
          ? "FREE"
          : formatMoney(price, plan.currency || "USD")
      }`;
  }

  hideError(elements.orderError);

  if (elements.customerPhone) {
    elements.customerPhone.value = "";
  }

  if (elements.referenceBoxes) {
    elements.referenceBoxes
      .querySelectorAll("input")
      .forEach(input => {
        input.value = "";
      });
  }

  showView(elements.detailsView);

  if (elements.customerPhone) {
    elements.customerPhone.focus();
  }
}


// =====================================================
// CUSTOMER REFERENCE
// =====================================================

function setupReferenceInputs() {
  if (!elements.referenceBoxes) return;

  const inputs = Array.from(
    elements.referenceBoxes.querySelectorAll("input")
  );

  inputs.forEach((input, index) => {
    input.addEventListener("input", () => {
      input.value = input.value.replace(/\D/g, "").slice(0, 1);

      if (input.value && inputs[index + 1]) {
        inputs[index + 1].focus();
      }
    });

    input.addEventListener("keydown", event => {
      if (
        event.key === "Backspace" &&
        !input.value &&
        inputs[index - 1]
      ) {
        inputs[index - 1].focus();
      }
    });

    input.addEventListener("paste", event => {
      event.preventDefault();

      const pasted = (
        event.clipboardData ||
        window.clipboardData
      ).getData("text");

      const digits = pasted.replace(/\D/g, "").slice(0, 4);

      inputs.forEach((box, i) => {
        box.value = digits[i] || "";
      });

      const nextEmpty = inputs.find(box => !box.value);

      if (nextEmpty) {
        nextEmpty.focus();
      } else if (inputs.length) {
        inputs[inputs.length - 1].focus();
      }
    });
  });
}


function getCustomerReference() {
  if (!elements.referenceBoxes) return "";

  const inputs = Array.from(
    elements.referenceBoxes.querySelectorAll("input")
  );

  return inputs.map(input => input.value).join("");
}


// =====================================================
// SUBMIT CUSTOMER ORDER
// =====================================================

async function submitOrder(event) {
  event.preventDefault();

  hideError(elements.orderError);

  if (!selectedPlan) {
    showError(
      elements.orderError,
      "Please select a data plan first."
    );
    return;
  }

  const phone = elements.customerPhone
    ? elements.customerPhone.value.trim()
    : "";

  const reference = getCustomerReference();

  if (!phone) {
    showError(elements.orderError, "Please enter your phone number.");
    return;
  }

  if (!/^[0-9+\-\s()]{7,20}$/.test(phone)) {
    showError(elements.orderError, "Please enter a valid phone number.");
    return;
  }

  if (!/^[0-9]{4}$/.test(reference)) {
    showError(
      elements.orderError,
      "Please enter your complete 4-digit customer reference."
    );
    return;
  }

  const planId = getPlanId(selectedPlan);

  if (!planId) {
    showError(
      elements.orderError,
      "The selected plan is invalid. Please select another plan."
    );
    return;
  }

  if (elements.submitOrder) {
    elements.submitOrder.disabled = true;
    elements.submitOrder.textContent = "Submitting Order...";
  }

  try {
    const data = await apiRequest("/api/orders", {
      method: "POST",
      body: JSON.stringify({
        phone,
        reference,
        planId
      })
    });

    const order = data.order || data.data || data;

    const orderId =
      order.id ||
      order.orderId ||
      order.order_id ||
      data.orderId ||
      data.order_id;

    if (!orderId) {
      throw new Error(
        "The server did not return an order ID. Please contact support."
      );
    }

    currentOrderId = String(orderId);

    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        orderId: currentOrderId
      })
    );

    showView(elements.processingView);

    startPolling();

  } catch (error) {
    console.error("Order submission error:", error);

    showError(
      elements.orderError,
      error.message || "Could not create your order. Please try again."
    );

  } finally {
    if (elements.submitOrder) {
      elements.submitOrder.disabled = false;
      elements.submitOrder.textContent = "Submit Order";
    }
  }
}


// =====================================================
// SIX-DIGIT CODE INPUT
// =====================================================

function setupActivationCodeInput() {
  if (!elements.activationCode) return;

  elements.activationCode.addEventListener("input", () => {
    elements.activationCode.value =
      elements.activationCode.value
        .replace(/\D/g, "")
        .slice(0, 6);

    hideError(elements.activationCodeError);
    hideError(elements.activationCodeSuccess);
  });

  elements.activationCode.addEventListener("paste", event => {
    event.preventDefault();

    const pasted = (
      event.clipboardData ||
      window.clipboardData
    ).getData("text");

    elements.activationCode.value =
      pasted.replace(/\D/g, "").slice(0, 6);
  });
}


// =====================================================
// SUBMIT ACTIVATION CODE
// =====================================================

async function submitActivationCode(event) {
  event.preventDefault();

  hideError(elements.activationCodeError);
  hideError(elements.activationCodeSuccess);

  if (!currentOrderId) {
    showError(
      elements.activationCodeError,
      "Your order could not be found. Please contact support."
    );
    return;
  }

  const code = elements.activationCode
    ? elements.activationCode.value.trim()
    : "";

  if (!/^[0-9]{6}$/.test(code)) {
    showError(
      elements.activationCodeError,
      "Please enter a valid six-digit activation code."
    );
    return;
  }

  if (elements.verifyActivationCode) {
    elements.verifyActivationCode.disabled = true;
    elements.verifyActivationCode.textContent = "Submitting Code...";
  }

  try {
    await apiRequest(
      `/api/orders/${encodeURIComponent(currentOrderId)}/submit-code`,
      {
        method: "POST",
        body: JSON.stringify({
          code: code,
          activationCode: code
        })
      }
    );

    if (elements.activationCode) {
      elements.activationCode.value = "";
    }

    showView(elements.activationView);

    startPolling();

    pollOrderStatus();

  } catch (error) {
    console.error("Code submission error:", error);

    showError(
      elements.activationCodeError,
      error.message || "Could not submit your code. Please try again."
    );

  } finally {
    if (elements.verifyActivationCode) {
      elements.verifyActivationCode.disabled = false;
      elements.verifyActivationCode.textContent =
        "Submit Activation Code";
    }
  }
}


// =====================================================
// GET CURRENT ORDER
// =====================================================

async function getCurrentOrder() {
  if (!currentOrderId) {
    throw new Error("No active order.");
  }

  return await apiRequest(
    `/api/orders/${encodeURIComponent(currentOrderId)}`
  );
}


// =====================================================
// EXTRACT ORDER STATUS
// =====================================================

function getOrderStatus(data) {
  const order = data.order || data.data || data;

  return String(
    order.status ||
    data.status ||
    ""
  ).toLowerCase();
}


// =====================================================
// ACTIVATION PROCESSING MESSAGE
// =====================================================

function displayActivationProcessingMessage() {
  const heading = elements.activationView?.querySelector("h2");
  const message = elements.activationView?.querySelector(".status-message");

  if (heading) {
    heading.textContent = "Activation Processing Confirmation";
  }

  if (message) {
    message.innerHTML = `
      <p>
        Your activation request has been successfully received
        and is currently being processed by our team.
      </p>

      <p>
        Thank you for choosing <strong>Starlink to Cell</strong>.
        We appreciate your patience as we review and verify
        your activation request.
      </p>

      <p>
        You will receive a confirmation notification once
        your activation has been successfully completed.
      </p>

      <p>
        <strong>Order ID:</strong>
        ${escapeHtml(currentOrderId || "")}
      </p>

      <p>
        Please keep your Order ID for future reference.
      </p>

      <p>
        Thank you for your trust and for choosing
        <strong>Starlink to Cell</strong>!
      </p>
    `;
  }
}


// =====================================================
// UPDATE ORDER DISPLAY
// =====================================================

function updateOrderDisplay(data) {
  const order = data.order || data.data || data;

  const status = getOrderStatus(data);

  switch (status) {

    // ORDER RECEIVED

    case "preparing_order":
    case "pending":
    case "processing":

      showView(elements.processingView);

      break;


    // ADMIN HAS ALLOWED CODE ENTRY

    case "awaiting_code": {

      const alreadyOnCodeScreen =
        activeView === elements.codeEntryView;

      showView(elements.codeEntryView);

      // IMPORTANT:
      // Do not clear the activation input during polling.

      if (!alreadyOnCodeScreen) {
        hideError(elements.activationCodeError);
        hideError(elements.activationCodeSuccess);

        if (elements.verifyActivationCode) {
          elements.verifyActivationCode.disabled = false;
          elements.verifyActivationCode.textContent =
            "Submit Activation Code";
        }
      }

      break;
    }


    // CUSTOMER HAS SUBMITTED CODE

    case "code_submitted":

      showView(elements.activationView);

      displayActivationProcessingMessage();

      break;


    // ADMIN HAS CONFIRMED ACTIVATION

    case "activated":

      stopPolling();

      if (elements.successHeading) {
        elements.successHeading.textContent =
          "Activation Successful!";
      }

      if (elements.successMessage) {
        elements.successMessage.textContent =
          "Your activation has been confirmed successfully. Thank you for choosing Starlink to Cell.";
      }

      if (elements.successOrderId) {
        elements.successOrderId.textContent =
          order.id || currentOrderId || "";
      }

      showView(elements.successView);

      break;


    // ORDER REJECTED

    case "rejected":

      stopPolling();

      if (elements.rejectedHeading) {
        elements.rejectedHeading.textContent =
          "Order Could Not Be Approved";
      }

      if (elements.rejectedMessage) {
        elements.rejectedMessage.textContent =
          "Your order could not be approved. Please contact our support team for assistance.";
      }

      if (elements.rejectedSupport) {
        elements.rejectedSupport.textContent =
          "Thank you for your understanding.";
      }

      showView(elements.rejectedView);

      break;


    default:

      console.warn("Unrecognized order status:", status);

      break;
  }
}


// =====================================================
// POLL ORDER STATUS
// =====================================================

async function pollOrderStatus() {
  if (!currentOrderId || pollingInProgress) {
    return;
  }

  pollingInProgress = true;

  try {
    const data = await getCurrentOrder();

    updateOrderDisplay(data);

  } catch (error) {
    console.error("Order status check error:", error);

  } finally {
    pollingInProgress = false;
  }
}


// =====================================================
// START AUTOMATIC POLLING
// =====================================================

function startPolling() {
  stopPolling();

  if (!currentOrderId) return;

  pollOrderStatus();

  pollingTimer = setInterval(() => {
    pollOrderStatus();
  }, POLL_INTERVAL);
}


// =====================================================
// STOP AUTOMATIC POLLING
// =====================================================

function stopPolling() {
  if (pollingTimer) {
    clearInterval(pollingTimer);
    pollingTimer = null;
  }
}


// =====================================================
// RESTORE PREVIOUS ORDER
// =====================================================

function restorePreviousOrder() {
  const saved = localStorage.getItem(STORAGE_KEY);

  if (!saved) {
    return false;
  }

  try {
    const order = JSON.parse(saved);

    if (!order || !order.orderId) {
      localStorage.removeItem(STORAGE_KEY);
      return false;
    }

    currentOrderId = String(order.orderId);

    showView(elements.processingView);

    startPolling();

    return true;

  } catch (error) {
    console.error("Saved order restoration error:", error);

    localStorage.removeItem(STORAGE_KEY);

    return false;
  }
}


// =====================================================
// CANCEL ORDER / RETURN TO PLANS
// =====================================================

function returnToPlans() {
  stopPolling();

  currentOrderId = null;
  selectedPlan = null;

  localStorage.removeItem(STORAGE_KEY);

  if (elements.orderForm) {
    elements.orderForm.reset();
  }

  if (elements.activationForm) {
    elements.activationForm.reset();
  }

  hideError(elements.orderError);
  hideError(elements.activationCodeError);
  hideError(elements.activationCodeSuccess);

  showView(elements.plansView);

  loadPlans();
}


// =====================================================
// EVENT LISTENERS
// =====================================================

function setupEventListeners() {

  if (elements.orderForm) {
    elements.orderForm.addEventListener(
      "submit",
      submitOrder
    );
  }

  if (elements.activationForm) {
    elements.activationForm.addEventListener(
      "submit",
      submitActivationCode
    );
  }

  if (elements.cancelOrder) {
    elements.cancelOrder.addEventListener(
      "click",
      returnToPlans
    );
  }

  if (elements.returnPlans) {
    elements.returnPlans.addEventListener(
      "click",
      returnToPlans
    );
  }

  setupReferenceInputs();

  setupActivationCodeInput();
}


// =====================================================
// APPLICATION STARTUP
// =====================================================

document.addEventListener("DOMContentLoaded", () => {

  setupEventListeners();

  const restored = restorePreviousOrder();

  if (!restored) {
    showView(elements.plansView);
    loadPlans();
  }

});


// =====================================================
// END OF APPLICATION
// =====================================================
