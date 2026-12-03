import { LitElement, html } from 'lit';

export class AcmeTabs extends LitElement {
  static properties = {
    active: { type: String },
    count: { type: Number, attribute: 'tab-count' },
  };

  render() {
    return html`<slot name="tab"></slot>`;
  }
}
customElements.define('acme-tabs', AcmeTabs);
