?variant="standard" id="62841"}
```javascript
"use strict";

// =====================================================
// CONFIGURATION
// =====================================================

const API_BASE = "";
const STORAGE_KEY = "stc_current_order";
const POLL_INTERVAL = 5000;

let selectedPlan = null;
let currentOrderId = null;
let pollingTimer = null;
let pollingInProgress = false;
let activeView = null;
let codeSubmissionInProgress = false;
let orderSubmissionInProgress = false;


// =====================================================
// DOM ELEMENTS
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
  if (!view) return;

  if (activeView === view && !view.hidden) return;

  const allViews = [
    elements.plansView,
    elements.detailsView,
    elements.processingView,
    elements.codeEntryView,
    elements.activationView,
    elements.successView,
    elements.rejectedView
  ];

  allViews.forEach(item => {
    if (item) item.hidden = true;
  });

  view.hidden = false;
  activeView = view;

  window.scrollTo({
    top: 0,
    behavior: "smooth"
  });
}


function showError(element, message) {
  if (!element) return;

  element.textContent = message;
  element.hidden = false;
}


function hideError(element) {
  if (!element) return;

  element.textContent = "";
  element.hidden = true;
}


function escapeHTML(value) {
  return String(value ?? "").replace(/[&<>"']/g, character => {
    const replacements = {
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#039;"
    };

    return replacements[character];
  });
}


function formatPrice(plan) {
  const price = Number(
    plan.price ?? plan.amount ?? plan.cost ?? 0
  );

  const currency = plan.currency || "USD";

  if (price <= 0) return "FREE";

  return `${currency} ${price.toFixed(2)}`;
}


function getPlanId(plan) {
  return (
    plan.id ??
    plan.plan_id ??
    plan.planId ??
    null
  );
}


function isFreePlan(plan) {
  const price = Number(
    plan.price ?? plan.amount ?? plan.cost ?? 0
  );

  return (
    plan.is_free === true ||
    plan.free === true ||
    price <= 0
  );
}


function getPlanName(plan) {
  return (
    plan.name ||
    plan.plan_name ||
    plan.title ||
    "Data Plan"
  );
}


function getPlanValidity(plan) {
  return (
    plan.validity ||
    plan.validity_days ||
    plan.duration ||
    ""
  );
}


function getPlanData(plan) {
  return (
    plan.data_amount ||
    plan.data ||
    plan.description ||
    ""
  );
}


// =====================================================
// API REQUEST HELPER
// =====================================================

async function apiRequest(endpoint, options = {}) {

  const response = await fetch(API_BASE + endpoint, {
    ...options,

    headers: {
      ...(options.headers || {}),
      "Content-Type": "application/json"
    }
  });

  let data;

  try {
    data = await response.json();
  } catch {
    throw new Error(
      "The server returned an invalid response. Please try again."
    );
  }

  if (!response.ok) {
    throw new Error(
      data.message ||
      data.error ||
      "The request could not be completed."
    );
  }

  return data;
}


// =====================================================
// LOAD DATA PLANS
// =====================================================

async function loadPlans() {
  if (!elements.plansContainer) {
    console.error("Plans container not found in HTML.");
    return;
  }

  elements.plansContainer.innerHTML = `
    <div class="plans-loading">
      Loading available plans...
    </div>
  `;

  hideError(elements.plansError);

  try {
    const data = await apiRequest("/api/plans");

    console.log("Plans API response:", data);

    if (!data || data.success !== true) {
      throw new Error(
        data?.message || "The server could not load available plans."
      );
    }

    if (!Array.isArray(data.plans)) {
      throw new Error("Invalid plans response from server.");
    }

    const plans = data.plans.filter(plan => plan.active === true);

    if (plans.length === 0) {
      elements.plansContainer.innerHTML = `
        <p>No data plans are currently available.</p>
      `;
      return;
    }

    renderPlans(plans);

  } catch (error) {
    console.error("Plan loading error:", error);

    elements.plansContainer.innerHTML = "";

    showError(
      elements.plansError,
      error.message || "Unable to load data plans. Please try again."
    );
  }
}

//======================================================
// FREE PLANS
//======================================================
function isFreePlan(plan) {
  if (!plan) return false;

  return Number(plan.price) === 0;
}

// =====================================================
// RENDER FREE AND PAID PLANS
// =====================================================

function renderPlans(plans) {
  if (!elements.plansContainer) return;

  elements.plansContainer.innerHTML = "";

  // Separate free and paid plans using the actual price
  const freePlans = plans.filter(plan => {
    return Number(plan.price) === 0;
  });

  const paidPlans = plans.filter(plan => {
    return Number(plan.price) > 0;
  });

  // FREE PLANS SECTION
  if (freePlans.length > 0) {
    const freeSection = document.createElement("section");

    freeSection.className = "plan-category free-plans-section";

    freeSection.innerHTML = `
      <h2 class="plans-section-title">Free Plans</h2>

      <p class="plans-section-description">
        Try Starlink to Cell with our free offers.
      </p>

      <div class="plans-grid free-plans-grid"></div>
    `;

    const grid = freeSection.querySelector(".plans-grid");

    freePlans.forEach(plan => {
      grid.appendChild(createPlanCard(plan, true));
    });

    elements.plansContainer.appendChild(freeSection);
  }

  // PAID PLANS SECTION
  if (paidPlans.length > 0) {
    const paidSection = document.createElement("section");

    paidSection.className = "plan-category paid-plans-section";

    paidSection.innerHTML = `
      <h2 class="plans-section-title">Paid Plans</h2>

      <p class="plans-section-description">
        Choose a data package that suits your needs.
      </p>

      <div class="plans-grid paid-plans-grid"></div>
    `;

    const grid = paidSection.querySelector(".plans-grid");

    paidPlans.forEach(plan => {
      grid.appendChild(createPlanCard(plan, false));
    });

    elements.plansContainer.appendChild(paidSection);
  }

  // FALLBACK
  if (freePlans.length === 0 && paidPlans.length === 0) {
    elements.plansContainer.innerHTML = `
      <p class="plans-empty">
        No data plans are currently available.
      </p>
    `;
  }
}


// =====================================================
// CREATE PLAN CARD
// =====================================================

function createPlanCard(plan, free = false) {
  const card = document.createElement("article");

  card.className = free
    ? "plan-card free-plan-card"
    : "plan-card paid-plan-card";

  const name = escapeHTML(getPlanName(plan));
  const dataAmount = escapeHTML(getPlanData(plan));
  const validity = escapeHTML(getPlanValidity(plan));
  const price = escapeHTML(formatPrice(plan));

  card.innerHTML = `
    <div class="plan-card-badge">
      ${free ? "FREE OFFER" : "DATA PLAN"}
    </div>

    <h3>${name}</h3>

    ${dataAmount ? `<p>${dataAmount}</p>` : ""}

    ${validity ? `<p>Validity: ${validity}</p>` : ""}

    <div class="plan-card-price">${price}</div>

    <button
      type="button"
      class="select-plan-button"
      data-plan-id="${escapeHTML(String(plan.id))}"
      data-plan-type="${free ? "free" : "paid"}"
    >
      ${free ? "Claim Free Plan" : "View Details →"}
    </button>
  `;

  card.querySelector(".select-plan-button")
    .addEventListener("click", () => {
      selectPlan(plan);
    });

  return card;
}


// =====================================================
// SELECT PLAN
// =====================================================

function selectPlan(plan) {

  const planId = getPlanId(plan);

  if (
    !plan ||
    planId === null ||
    planId === undefined ||
    planId === ""
  ) {

    alert(
      "This plan is currently unavailable. Please try another plan."
    );

    return;
  }

  selectedPlan = plan;

  const name = getPlanName(plan);
  const price = formatPrice(plan);
  const validity = getPlanValidity(plan);
  const dataAmount = getPlanData(plan);

  if (elements.selectedPlanSummary) {

    elements.selectedPlanSummary.innerHTML = `
      <strong>Selected Plan</strong><br>

      ${escapeHTML(name)}<br>

      ${dataAmount
        ? escapeHTML(dataAmount) + "<br>"
        : ""}

      ${validity
        ? "Validity: " + escapeHTML(validity) + "<br>"
        : ""}

      <strong>Price: ${escapeHTML(price)}</strong>
    `;
  }

  elements.orderForm?.reset();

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

  hideError(elements.orderError);

  orderSubmissionInProgress = false;

  if (elements.submitOrder) {

    elements.submitOrder.disabled = false;

    elements.submitOrder.textContent = "CONTINUE";
  }

  showView(elements.detailsView);

  setTimeout(() => {
    elements.customerPhone?.focus();
  }, 200);
}


// =====================================================
// FOUR-DIGIT PAYMENT REFERENCE INPUT
// =====================================================

function setupReferenceInputs() {

  if (!elements.referenceBoxes) return;

  const inputs = Array.from(
    elements.referenceBoxes.querySelectorAll("input")
  );

  inputs.forEach((input, index) => {

    input.inputMode = "numeric";
    input.maxLength = 1;

    input.addEventListener("input", () => {

      input.value = input.value
        .replace(/\D/g, "")
        .slice(0, 1);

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

        event.preventDefault();

        inputs[index - 1].focus();

      }

      if (
        event.key === "ArrowLeft" &&
        inputs[index - 1]
      ) {

        event.preventDefault();

        inputs[index - 1].focus();
      }

      if (
        event.key === "ArrowRight" &&
        inputs[index + 1]
      ) {

        event.preventDefault();

        inputs[index + 1].focus();
      }
    });


    input.addEventListener("paste", event => {

      const clipboard = event.clipboardData;

      if (!clipboard) return;

      const pasted = clipboard.getData("text");

      const digits = pasted
        .replace(/\D/g, "")
        .slice(0, 4);

      if (!digits) return;

      event.preventDefault();

      digits.split("").forEach((digit, digitIndex) => {

        if (inputs[digitIndex]) {
          inputs[digitIndex].value = digit;
        }
      });

      const nextEmpty = inputs.find(item => !item.value);

      if (nextEmpty) {
        nextEmpty.focus();
      } else {
        inputs[inputs.length - 1]?.focus();
      }
    });

  });
}


function getPaymentReference() {

  if (!elements.referenceBoxes) return "";

  return Array.from(
    elements.referenceBoxes.querySelectorAll("input")
  )
    .map(input => input.value.trim())
    .join("");
}


// =====================================================
// SUBMIT ORDER
// =====================================================

async function submitOrder(event) {

  event.preventDefault();

  if (orderSubmissionInProgress) return;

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

  const reference = getPaymentReference();

  if (!phone) {

    showError(
      elements.orderError,
      "Please enter your mobile number."
    );

    elements.customerPhone?.focus();

    return;
  }

  if (!/^[0-9+()\-\s]{7,20}$/.test(phone)) {

    showError(
      elements.orderError,
      "Please enter a valid mobile number."
    );

    elements.customerPhone?.focus();

    return;
  }

  if (!/^\d{4}$/.test(reference)) {

    showError(
      elements.orderError,
      "Please enter all four digits of your payment reference."
    );

    const inputs = Array.from(
      elements.referenceBoxes?.querySelectorAll("input") || []
    );

    const firstEmpty = inputs.find(input => !input.value);

    firstEmpty?.focus();

    return;
  }

  const planId = getPlanId(selectedPlan);

  if (planId === null || planId === undefined || planId === "") {

    showError(
      elements.orderError,
      "The selected plan could not be identified. Please select it again."
    );

    return;
  }

  orderSubmissionInProgress = true;

  if (elements.submitOrder) {

    elements.submitOrder.disabled = true;

    elements.submitOrder.textContent =
      "Preparing Your Order...";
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
      order.orderId ||
      order.order_id ||
      order.id ||
      data.orderId ||
      data.order_id;

    if (!orderId) {

      throw new Error(
        data.message ||
        "The server did not return an order number. Please try again."
      );
    }

    currentOrderId = String(orderId);

    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        orderId: currentOrderId,
        createdAt: Date.now()
      })
    );

    showView(elements.processingView);

    startPolling();

  } catch (error) {

    console.error("Order submission error:", error);

    showError(
      elements.orderError,
      error.message ||
      "Could not create your order. Please try again."
    );

    orderSubmissionInProgress = false;

    if (elements.submitOrder) {

      elements.submitOrder.disabled = false;

      elements.submitOrder.textContent = "CONTINUE";
    }
  }
}


// =====================================================
// SIX-DIGIT ACTIVATION CODE INPUT
// =====================================================

function setupActivationCodeInput() {

  if (!elements.activationCode) return;

  elements.activationCode.inputMode = "numeric";

  elements.activationCode.maxLength = 6;

  elements.activationCode.addEventListener("input", () => {

    const cleaned = elements.activationCode.value
      .replace(/\D/g, "")
      .slice(0, 6);

    elements.activationCode.value = cleaned;

    hideError(elements.activationCodeError);

    hideError(elements.activationCodeSuccess);
  });
}


// =====================================================
// SUBMIT ACTIVATION CODE
// =====================================================

async function submitActivationCode(event) {

  event.preventDefault();

  if (codeSubmissionInProgress) return;

  hideError(elements.activationCodeError);

  hideError(elements.activationCodeSuccess);

  if (!currentOrderId) {

    showError(
      elements.activationCodeError,
      "Your order session could not be found. Please contact support."
    );

    return;
  }

  const code = elements.activationCode
    ? elements.activationCode.value.trim()
    : "";

  if (!/^\d{6}$/.test(code)) {

    showError(
      elements.activationCodeError,
      "Please enter the complete six-digit activation code."
    );

    return;
  }

  codeSubmissionInProgress = true;

  if (elements.verifyActivationCode) {

    elements.verifyActivationCode.disabled = true;

    elements.verifyActivationCode.textContent =
      "Submitting...";
  }

  try {

    await apiRequest(
      `/api/orders/${encodeURIComponent(currentOrderId)}/submit-code`,
      {
        method: "POST",

        body: JSON.stringify({
          code,
          activationCode: code
        })
      }
    );

    if (elements.activationCode) {
      elements.activationCode.value = "";
    }

    showView(elements.activationView);

    pollOrderStatus();

  } catch (error) {

    console.error(
      "Activation code submission error:",
      error
    );

    showError(
      elements.activationCodeError,
      error.message ||
      "Unable to submit the code. Please try again."
    );

    codeSubmissionInProgress = false;

    if (elements.verifyActivationCode) {

      elements.verifyActivationCode.disabled = false;

      elements.verifyActivationCode.textContent =
        "SUBMIT CODE";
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

  return apiRequest(
    `/api/orders/${encodeURIComponent(currentOrderId)}`
  );
}


// =====================================================
// GET ORDER STATUS
// =====================================================

function getOrderStatus(data) {

  const order = data.order || data.data || data;

  return String(
    order.status ||
    data.status ||
    ""
  ).toLowerCase().trim();
}


// =====================================================
// ACTIVATION PROCESSING MESSAGE
// =====================================================

function displayActivationProcessingMessage(data) {

  const order = data.order || data.data || data;

  const heading = elements.activationView?.querySelector("h2");

  const message = elements.activationView?.querySelector(
    ".status-message"
  );

  if (heading) {

    heading.textContent =
      "Activation Processing Confirmation";
  }

  if (message) {

    const orderId = escapeHTML(
      order.id ||
      order.orderId ||
      order.order_id ||
      currentOrderId ||
      ""
    );

    message.innerHTML = `
      Your activation request has been successfully received
      and is currently being processed by our team.

      <br><br>

      <strong>Order ID:</strong> ${orderId}
    `;
  }
}


// =====================================================
// UPDATE ORDER DISPLAY
// =====================================================

function updateOrderDisplay(data) {

  const status = getOrderStatus(data);

  switch (status) {

    // ---------------------------------------------
    // ORDER PREPARATION
    // ---------------------------------------------

    case "preparing_order":
    case "pending":
    case "processing":

      if (!codeSubmissionInProgress) {
        showView(elements.processingView);
      }

      break;


    // ---------------------------------------------
    // WAITING FOR CODE ENTRY
    // ---------------------------------------------

    case "awaiting_code":

      if (!codeSubmissionInProgress) {

        if (activeView !== elements.codeEntryView) {

          showView(elements.codeEntryView);

          hideError(elements.activationCodeError);

          hideError(elements.activationCodeSuccess);

          if (elements.activationCode) {
            elements.activationCode.value = "";
          }

          if (elements.verifyActivationCode) {

            elements.verifyActivationCode.disabled = false;

            elements.verifyActivationCode.textContent =
              "SUBMIT CODE";
          }
        }
      }

      break;


    // ---------------------------------------------
    // CODE SUBMITTED
    // ---------------------------------------------

    case "code_submitted":

      displayActivationProcessingMessage(data);

      showView(elements.activationView);

      break;


    // ---------------------------------------------
    // ACTIVATED SUCCESSFULLY
    // ---------------------------------------------

    case "activated":

      stopPolling();

      codeSubmissionInProgress = false;

      orderSubmissionInProgress = false;

      localStorage.removeItem(STORAGE_KEY);

      if (elements.successHeading) {

        elements.successHeading.textContent =
          "Activation Successful!";
      }

      if (elements.successMessage) {

        elements.successMessage.textContent =
          "Your Starlink to Cell activation has been completed successfully. Thank you for choosing Starlink to Cell.";
      }

      if (elements.successOrderId) {

        elements.successOrderId.textContent =
          currentOrderId || "";
      }

      showView(elements.successView);

      break;


    // ---------------------------------------------
    // ORDER REJECTED
    // ---------------------------------------------

    case "rejected":

      stopPolling();

      codeSubmissionInProgress = false;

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

      console.warn(
        "Unrecognized order status:",
        status
      );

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

    console.error(
      "Order status check error:",
      error
    );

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

  if (!saved) return false;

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

    console.error(
      "Saved order restoration error:",
      error
    );

    localStorage.removeItem(STORAGE_KEY);

    return false;
  }
}


// =====================================================
// RETURN TO PLANS
// =====================================================

function returnToPlans() {

  stopPolling();

  currentOrderId = null;

  selectedPlan = null;

  pollingInProgress = false;

  codeSubmissionInProgress = false;

  orderSubmissionInProgress = false;

  localStorage.removeItem(STORAGE_KEY);

  if (elements.orderForm) {
    elements.orderForm.reset();
  }

  if (elements.activationForm) {
    elements.activationForm.reset();
  }

  if (elements.referenceBoxes) {

    elements.referenceBoxes
      .querySelectorAll("input")
      .forEach(input => {
        input.value = "";
      });
  }

  hideError(elements.orderError);

  hideError(elements.activationCodeError);

  hideError(elements.activationCodeSuccess);

  if (elements.submitOrder) {

    elements.submitOrder.disabled = false;

    elements.submitOrder.textContent = "CONTINUE";
  }

  if (elements.verifyActivationCode) {

    elements.verifyActivationCode.disabled = false;

    elements.verifyActivationCode.textContent =
      "SUBMIT CODE";
  }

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
```
