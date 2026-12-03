import { Avatar } from 'profile/Avatar';
import { links } from '@/Nav';

export const load = () => import('checkout/Cart').then((m) => m.Cart);
export const view = [Avatar, links];
