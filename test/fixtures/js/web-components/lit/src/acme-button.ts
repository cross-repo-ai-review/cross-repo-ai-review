import { LitElement, html } from 'lit';
import { customElement, property } from 'lit/decorators.js';

@customElement('acme-button')
export class AcmeButton extends LitElement {
  @property() label = 'Click';
  @property({ type: Boolean, reflect: true }) disabled = false;
  @property({ attribute: 'button-kind' }) kind: 'primary' | 'ghost' = 'primary';

  private press() {
    this.dispatchEvent(new CustomEvent<number>('pressed', { detail: 1 }));
    this.dispatchEvent(new Event('closed'));
  }

  render() {
    return html`<button @click=${this.press}><slot name="icon"></slot><slot></slot></button>`;
  }
}
