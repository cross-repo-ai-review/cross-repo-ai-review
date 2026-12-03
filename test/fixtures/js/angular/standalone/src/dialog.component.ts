import { Component, EventEmitter, Input, Output } from '@angular/core';

@Component({
  selector: 'acme-dialog',
  standalone: true,
  templateUrl: './dialog.component.html',
  inputs: ['size: dialogSize'],
  outputs: ['dismissed'],
})
export class DialogComponent {
  @Input() title = 'Dialog';
  @Output() confirm = new EventEmitter<boolean>();
}
