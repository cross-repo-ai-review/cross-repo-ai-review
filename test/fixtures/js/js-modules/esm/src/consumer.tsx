import * as Lib from 'some-lib';
import Default, { named as renamed, Widget } from 'other-lib';
import type { Config } from 'config-lib';
import 'side-effect-lib';

export function demo(config: Config) {
  const local = (Widget: number) => Widget + 1;
  renamed();
  new Lib.Client();
  const view = <Widget size={1} />;
  Lib.helper();
  return [Default, local, view, import('remote/Module').then((m) => m.Page)];
}
