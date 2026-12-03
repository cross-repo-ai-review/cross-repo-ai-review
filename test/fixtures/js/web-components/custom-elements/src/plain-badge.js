export class PlainBadge extends HTMLElement {
  static get observedAttributes() {
    return ['count', 'tone'];
  }
  connectedCallback() {
    this.attachShadow({ mode: 'open' }).innerHTML = '<span><slot name="label"></slot><slot></slot></span>';
    this.dispatchEvent(new CustomEvent('ready'));
  }
}
customElements.define('plain-badge', PlainBadge);
