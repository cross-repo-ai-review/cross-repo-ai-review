export default class Card {
  constructor(public title: string, private secret: string) {}
  render() {
    return this.title;
  }
  static of(title: string) {
    return new Card(title, '');
  }
  #hidden() {}
  protected internal() {}
  private alsoHidden = 1;
}
