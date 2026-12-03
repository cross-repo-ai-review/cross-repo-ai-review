import { LitElement, html } from 'lit';
import { SharedCard, SharedList } from '@acme/shared';

export class AppShell extends LitElement {
  render() {
    return html`
      <shared-card title="Hi" .items=${this.items} ?open=${this.open} @selected=${this.pick}>
        <h1 slot="header">Title</h1>
        body
      </shared-card>
      <acme-shared-list></acme-shared-list>
      <div></div>
    `;
  }
}
