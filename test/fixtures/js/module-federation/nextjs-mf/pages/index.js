import dynamic from 'next/dynamic';

const Cart = dynamic(() => import('shop/cart'));
export default function Home() {
  return <Cart />;
}
