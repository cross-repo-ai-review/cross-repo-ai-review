import { loadRemoteModule } from '@angular-architects/native-federation';

export const routes = [
  {
    path: 'flights',
    loadComponent: () =>
      loadRemoteModule('mfe1', './Component').then((m) => m.AppComponent),
  },
  {
    path: 'cart',
    loadChildren: () =>
      loadRemoteModule({ remoteName: 'mfe2', exposedModule: './routes' }).then((m) => m.CART_ROUTES),
  },
  { path: 'dynamic', loadComponent: () => loadRemoteModule({ remoteEntry: 'http://x/e.json', exposedModule: './X' }) },
];
