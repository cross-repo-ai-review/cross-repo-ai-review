import { useSelector } from 'react-redux';
import type { RootState } from './cart-slice';

export const selectCoupon = (state: RootState) => state.cart.coupon;

export function CartBadge() {
  const count = useSelector((s: RootState) => s.cart.items.length);
  const { name } = useSelector(({ user }: RootState) => ({ name: user.name }));
  return `${name}: ${count}`;
}
