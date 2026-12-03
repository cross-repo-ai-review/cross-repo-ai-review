import { Component, EventEmitter, Input, Output } from '@angular/core';

@Component({
  selector: 'acme-tabs',
  template: `
    <div class="tabs">
      <ng-content select="[tab]"></ng-content>
      <ng-content></ng-content>
    </div>
  `,
})
export class TabsComponent {
  @Input() active!: string;
  @Input({ required: true }) id: string = '';
  @Input('dir') direction: 'top' | 'bottom' = 'top';
  @Input() set label(value: string) {}
  @Output() changed = new EventEmitter<string>();
  @Output('closed') close = new EventEmitter<void>();
}
