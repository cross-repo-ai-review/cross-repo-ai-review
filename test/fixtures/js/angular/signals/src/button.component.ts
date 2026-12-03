import { Component, input, model, output } from '@angular/core';

@Component({
  selector: 'acme-button',
  template: `<button><ng-content /></button>`,
})
export class ButtonComponent {
  label = input.required<string>();
  size = input<'sm' | 'lg'>('sm');
  kind = input('primary', { alias: 'variant' });
  value = model<number>(0);
  pressed = output<MouseEvent>();
  closed = output<void>({ alias: 'dismissed' });
}
