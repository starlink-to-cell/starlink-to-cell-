"use strict";

// =====================================================
// STARLINK TO CELL
// CUSTOMER APPLICATION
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

  selectedPlanSummary:
    document.getElementById("selected-plan-summary"),

  orderForm: document.getElementById("order-form"),

  customerPhone: document.getElementById("customer-phone"),

  referenceBoxes: document.querySelectorAll(
    "#reference-boxes input"
  ),

  orderError: document.getElementById("order-error"),

  submitOrder: document.getElementById("submit-order"),

  cancelOrder: document.getElementById("cancel-order"),

  activationForm:
    document.getElementById("activation-code-form"),

  activationCode:
    document.getElementById("activation-code"),

  activationCodeError:
    document.getElementById("activation-code-error"),

  activationCodeSuccess:
    document.getElementById("activation-code-success"),

  verifyActivationCode:
    document.getElementById("verify-activation-code"),

  successHeading:
    document.getElementById("success-heading"),

  successMessage:
    document.getElementById("success-message"),

  successOrderId:
    document.getElementById("success-order-id"),

  rejectedHeading:
    document.getElementById("rejected-heading"),

  rejectedMessage:
    document.getElementById("rejected-message"),

  rejectedSupport:
    document.getElementById("rejected-support"),

  returnPlans:
    document.getElementById("return-plans")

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

  views.forEach(item => {

    if (item) {
      item.hidden = item !== view;
    }

  });

  activeView = view;

  window.scrollTo({
    top: 0,
    behavior: "smooth"
  });

}


function showError(element, message) {

  if (!element) return;

  element.textContent = message;
  element.style.display = "block";

}


function hideError(element) {

  if (!element) return;

  element.textContent = "";
  element.style.display = "none";

}


function escapeHTML(value) {

  return String(value ?? "").replace(
    /[&<>"']/g,
    character => {

      const entities = {
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#039;"
      };

      return entities[character];

    }
  );

}


function formatPrice(value) {

  if (value === undefined || value === null) {
    return "";
  }

  if (typeof value === "string") {
    return value;
  }

  return `USD ${Number(value).toFixed(2)}`;

}


// =====================================================
// API REQUEST HELPER
// =====================================================

async function apiRequest(endpoint, options = {}) {

  const response = await fetch(
    `${API_BASE}${endpoint}`,
    {
      ...options,

      headers: {
        "Content-Type": "application/json",
        ...(options.headers || {})
      }
    }
  );

  const text = await response.text();

  let data = {};

  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { message: text };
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
// PLAN INFORMATION HELPERS
// =====================================================

function getPlanId(plan) {

  return (
    plan.id ??
    plan.planId ??
    plan.plan_id
  );

}


function getPlanName(plan) {

  return (
    plan.name ||
    plan.title ||
    plan.planName ||
    plan.plan_name ||
    "Data Plan"
  );

}


function getPlanData(plan) {

  return (
    plan.data ||
    plan.dataAmount ||
    plan.data_amount ||
    plan.description ||
    ""
  );

}


function getPlanValidity(plan) {

  return (
    plan.validity ||
    plan.duration ||
    plan.period ||
    plan.validityPeriod ||
    plan.validity_period ||
    ""
  );

}


function getPlanPrice(plan) {

  return (
    plan.price ??
    plan.amount ??
    plan.cost ??
    ""
  );

}


// =====================================================
// LOAD DATA PLANS
// =====================================================

async function loadPlans() {

  if (!elements.plansContainer) {
    return;
  }

  elements.plansContainer.innerHTML = "";

  hideError(elements.plansError);

  try {

    const data = await apiRequest("/api/plans");

    const plans = Array.isArray(data)
      ? data
      : data.plans || data.data || [];

    if (!plans.length) {

      showError(
        elements.plansError,
        "No data plans are currently available."
      );

      return;

    }

    plans.forEach(plan => {

      const card = createPlanCard(plan);

      elements.plansContainer.appendChild(card);

    });

  } catch (error) {

    console.error("Plan loading error:", error);

    showError(
      elements.plansError,
      error.message || "Unable to load data plans. Please refresh."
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

  card.innerHTML = `

    <span class="badge">AVAILABLE PLAN</span>

    <h3>${escapeHTML(name)}</h3>

    <p>
      ${escapeHTML(data)}
    </p>

    <p>
      Validity:
      ${escapeHTML(validity)}
    </p>

    <div class="price">
      ${escapeHTML(formatPrice(price))}
    </div>

    <button type="button">
      View details →
    </button>

  `;

  const button = card.querySelector("button");

  button.addEventListener("click", () => {

    selectPlan(plan);

  });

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

    elements.selectedPlanSummary.innerHTML = `

      <span class="badge">SELECTED PACKAGE</span>

      <h3>${escapeHTML(name)}</h3>

      <p>${escapeHTML(data)}</p>

      <p>
        Validity: ${escapeHTML(validity)}
      </p>

      <div class="price">
        ${escapeHTML(formatPrice(price))}
      </div>

    `;

  }

  if (elements.orderForm) {
    elements.orderForm.reset();
  }

  hideError(elements.orderError);

  if (elements.referenceBoxes) {

    elements.referenceBoxes.forEach(input => {
      input.value = "";
    });

  }

  showView(elements.detailsView);

}


// =====================================================
// FOUR-DIGIT REFERENCE INPUT
// =====================================================

function setupReferenceInputs() {

  const inputs = Array.from(elements.referenceBoxes);

  if (!inputs.length) return;

  inputs.forEach((input, index) => {

    input.addEventListener("input", event => {

      const value = event.target.value.replace(/\D/g, "");

      event.target.value = value.slice(-1);

      if (value && index < inputs.length - 1) {

        inputs[index + 1].focus();

      }

    });


    input.addEventListener("keydown", event => {

      if (
        event.key === "Backspace" &&
        !input.value &&
        index > 0
      ) {

        inputs[index - 1].focus();

      }

    });


    input.addEventListener("paste", event => {

      event.preventDefault();

      const pasted = (
        event.clipboardData ||
        window.clipboardData
      ).getData("text").replace(/\D/g, "");

      pasted.slice(0, inputs.length).split("").forEach(
        (digit, position) => {

          if (inputs[position]) {
            inputs[position].value = digit;
          }

        }
      );

      const nextEmpty = inputs.find(item => !item.value);

      if (nextEmpty) {
        nextEmpty.focus();
      } else {
        inputs[inputs.length - 1].focus();
      }

    });

  });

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

  const phone = elements.customerPhone?.value.trim();

  const reference = Array.from(elements.referenceBoxes)
    .map(input => input.value)
    .join("");

  if (!phone) {

    showError(
      elements.orderError,
      "Please enter your mobile number."
    );

    return;

  }

  if (reference.length !== 4) {

    showError(
      elements.orderError,
      "Please enter your complete four-digit reference number."
    );

    return;

  }

  if (elements.submitOrder) {

    elements.submitOrder.disabled = true;

    elements.submitOrder.textContent =
      "Preparing Your Order...";

  }

  try {

    const data = await apiRequest(
      "/api/orders",
      {
        method: "POST",

        body: JSON.stringify({

          phone,

          reference,

          planId: getPlanId(selectedPlan)

        })

      }
    );

    const orderId =
      data.orderId ??
      data.order_id ??
      data.order?.id ??
      data.id;

    if (!orderId) {

      throw new Error(
        "The server did not return an order ID."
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

      elements.submitOrder.textContent = "Continue";

    }

  }

}


// =====================================================
// ACTIVATION CODE INPUT
// =====================================================

function setupActivationCodeInput() {

  if (!elements.activationCode) return;

  elements.activationCode.addEventListener(
    "input",
    event => {

      event.target.value =
        event.target.value.replace(/\D/g, "").slice(0, 6);

    }
  );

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
      "Your order session could not be found. Please contact support."
    );

    return;

  }

  const code = elements.activationCode?.value.trim();

  if (!/^\d{6}$/.test(code)) {

    showError(
      elements.activationCodeError,
      "Please enter the complete six-digit activation code."
    );

    return;

  }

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

    if (elements.activationView) {

      const message =
        elements.activationView.querySelector(".status-message");

      if (message) {

        message.textContent =
          "Your activation request has been successfully received and is currently being processed by our team. Please wait for confirmation.";

      }

    }

    startPolling();

  } catch (error) {

    console.error("Activation code submission error:", error);

    showError(
      elements.activationCodeError,
      error.message || "Unable to submit your activation code. Please try again."
    );

  } finally {

    if (elements.verifyActivationCode) {

      elements.verifyActivationCode.disabled = false;

      elements.verifyActivationCode.textContent =
        "Submit Code";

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
// GET ORDER STATUS
// =====================================================

function getOrderStatus(data) {

  return String(
    data.order?.status ||
    data.status ||
    data.orderStatus ||
    ""
  ).toLowerCase().replace(/[\s-]+/g, "_");

}


// =====================================================
// ACTIVATION PROCESSING MESSAGE
// =====================================================

function displayActivationProcessingMessage() {

  if (elements.activationView) {

    const heading =
      elements.activationView.querySelector("h2");

    if (heading) {

      heading.textContent =
        "Activation Processing Confirmation";

    }

    const message =
      elements.activationView.querySelector(".status-message");

    if (message) {

      message.textContent =
        "Your activation request has been successfully received and is currently being processed by our team.";

    }

  }

}


// =====================================================
// UPDATE CUSTOMER ORDER DISPLAY
// =====================================================

function updateOrderDisplay(data) {

  const status = getOrderStatus(data);

  console.log("Current order status:", status);


  switch (status) {


    // -----------------------------------------------
    // ORDER BEING PREPARED
    // -----------------------------------------------

    case "preparing_order":

    case "pending":

    case "processing":

      showView(elements.processingView);

      break;


    // -----------------------------------------------
    // ADMIN ALLOWS CODE ENTRY
    // -----------------------------------------------

    case "awaiting_code":

      if (activeView !== elements.codeEntryView) {

        showView(elements.codeEntryView);

        hideError(elements.activationCodeError);

        hideError(elements.activationCodeSuccess);

        if (elements.activationCode) {
          elements.activationCode.value = "";
        }

      }

      break;


    // -----------------------------------------------
    // CODE SUBMITTED / WAITING FOR ADMIN
    // -----------------------------------------------

    case "code_submitted":

      displayActivationProcessingMessage();

      showView(elements.activationView);

      break;


    // -----------------------------------------------
    // ACTIVATION SUCCESSFUL
    // -----------------------------------------------

    case "activated":

      stopPolling();

      if (elements.successHeading) {

        elements.successHeading.textContent =
          "Activation Successful!";

      }

      if (elements.successMessage) {

        elements.successMessage.textContent =
          "Your Starlink to Cell service has been activated successfully. Thank you for choosing Starlink to Cell. Keep your order details for your records.";

      }

      if (elements.successOrderId) {

        elements.successOrderId.textContent =
          currentOrderId || "";

      }

      localStorage.removeItem(STORAGE_KEY);

      showView(elements.successView);

      break;


    // -----------------------------------------------
    // ORDER REJECTED
    // -----------------------------------------------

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

      localStorage.removeItem(STORAGE_KEY);

      showView(elements.rejectedView);

      break;


    // -----------------------------------------------
    // UNKNOWN STATUS
    // -----------------------------------------------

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

    console.error(
      "Saved order restoration error:",
      error
    );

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
