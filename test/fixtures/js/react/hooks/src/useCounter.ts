import { useState } from 'react';

const actions = { reset() {}, step: 1 };

export function useCounter(initial = 0) {
  const [count, setCount] = useState(initial);
  return { count, increment: () => setCount(count + 1), ...actions };
}
