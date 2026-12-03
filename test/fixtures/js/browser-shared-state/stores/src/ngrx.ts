import { createFeature, createFeatureSelector, createReducer, createSelector, on, provideState } from '@ngrx/store';

interface OrdersState { list: string[]; loading: boolean }
const initialState: OrdersState = { list: [], loading: false };

export const ordersReducer = createReducer(initialState, on(load, (s) => ({ ...s, loading: true })));
export const ordersFeature = createFeature({ name: 'orders', reducer: ordersReducer });

export const providers = [provideState('catalog', createReducer({ products: [], page: 1 }))];

const selectAuth = createFeatureSelector<{ user: string; roles: string[] }>('auth');
export const selectRoles = createSelector(selectAuth, (auth) => auth.roles);

export class Orders {
  constructor(private store: Store) {}
  loading$ = this.store.select('orders', 'loading');
}
