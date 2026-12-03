import { Component } from '@angular/core';
import { CardComponent, AcmeCardListComponent } from '@acme/cards';
import { Helper } from '@acme/cards/helper';

@Component({
  selector: 'app-page',
  standalone: true,
  imports: [CardComponent, AcmeCardListComponent],
  template: `
    <acme-card [title]="t" kind="primary" (selected)="pick($event)" [(open)]="isOpen" *ngIf="ready">
      <h1 header>Title</h1>
      <span class="badge">1</span>
      body
    </acme-card>
    @for (c of cards; track c) {
      <acme-card-list [items]="cards" />
    }
    <mat-button />
  `,
})
export class PageComponent {}
