/** Properties of `window` that the browser provides: they are not state a micro-frontend shares. */
export const WINDOW_BUILTINS = new Set(
  `addEventListener removeEventListener dispatchEvent postMessage location document localStorage sessionStorage navigator history console setTimeout clearTimeout setInterval clearInterval fetch open close parent top opener frames self window name length innerWidth innerHeight outerWidth outerHeight scrollX scrollY pageXOffset pageYOffset devicePixelRatio screen matchMedia getComputedStyle requestAnimationFrame cancelAnimationFrame requestIdleCallback cancelIdleCallback alert confirm prompt print focus blur scroll scrollTo scrollBy performance crypto indexedDB caches customElements atob btoa queueMicrotask structuredClone Image URL URLSearchParams FormData Blob File FileReader XMLHttpRequest WebSocket Worker SharedWorker MutationObserver IntersectionObserver ResizeObserver CustomEvent Event EventTarget BroadcastChannel MessageChannel Promise Intl JSON Math Object Array Date Error Map Set Symbol WeakMap globalThis onload onerror onmessage onresize onscroll onpopstate onhashchange onbeforeunload onunload onstorage onfocus onblur isSecureContext origin trustedTypes visualViewport getSelection`.split(
    /\s+/,
  ),
);

/** DOM events the browser fires itself: listening to one of these is not listening to a shared event. */
export const DOM_EVENTS = new Set(
  `click dblclick mousedown mouseup mousemove mouseover mouseout mouseenter mouseleave contextmenu wheel keydown keyup keypress input change submit reset focus blur focusin focusout resize scroll load unload beforeunload DOMContentLoaded readystatechange popstate hashchange pagehide pageshow visibilitychange online offline error abort cancel close copy cut paste drag dragstart dragend dragover dragenter dragleave drop select selectionchange toggle play pause ended canplay canplaythrough timeupdate loadeddata loadedmetadata progress seeking seeked volumechange pointerdown pointerup pointermove pointerover pointerout pointerenter pointerleave pointercancel touchstart touchend touchmove touchcancel animationstart animationend animationiteration transitionstart transitionend transitionrun transitioncancel languagechange fullscreenchange fullscreenerror beforeinput compositionstart compositionend compositionupdate invalid message messageerror storage securitypolicyviolation unhandledrejection rejectionhandled devicemotion deviceorientation gamepadconnected gamepaddisconnected`.split(
    /\s+/,
  ),
);

export const STORAGE_METHODS = new Set([
  'getItem',
  'setItem',
  'removeItem',
  'clear',
  'key',
  'length',
]);
