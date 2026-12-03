import { lazy } from 'react';
import { DataGrid, useGridState } from 'grid-lib';

const Header = lazy(() => import('shell/Header').then((m) => ({ default: m.Header })));

export function App({ extra }: { extra: Record<string, unknown> }) {
  const { rows, sort } = useGridState();
  return (
    <>
      <Header title="Orders" />
      <DataGrid rows={rows} onSort={sort} key="grid" ref={null}>
        Totals
      </DataGrid>
      <DataGrid {...extra} />
    </>
  );
}
