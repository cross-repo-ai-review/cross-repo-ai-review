import { Component, Prop, Event, EventEmitter, Method, h } from '@stencil/core';

@Component({ tag: 'my-dialog', shadow: true })
export class MyDialog {
  @Prop() heading: string;
  @Prop({ reflect: true, mutable: true }) open = false;
  @Event() dismissed: EventEmitter<string>;
  @Event({ eventName: 'confirmed' }) confirm: EventEmitter<void>;

  @Method()
  async show() {
    this.open = true;
  }

  render() {
    return (
      <div>
        <slot name="header" />
        <slot />
      </div>
    );
  }
}
