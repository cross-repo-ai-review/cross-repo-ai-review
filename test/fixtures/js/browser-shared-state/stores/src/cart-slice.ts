import { configureStore, createSlice } from '@reduxjs/toolkit';

const initialState = { items: [] as string[], coupon: null as string | null };

export const cartSlice = createSlice({
  name: 'cartSlice',
  initialState,
  reducers: {
    add(state, action) {
      state.items.push(action.payload);
    },
  },
});

export const userSlice = createSlice({ name: 'user', initialState: { id: '', name: '' }, reducers: {} });

export const store = configureStore({ reducer: { cart: cartSlice.reducer, user: userSlice.reducer } });
export type RootState = ReturnType<typeof store.getState>;
