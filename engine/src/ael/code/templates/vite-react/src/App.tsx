import { useState } from 'react';
import { nextCount } from './count';

export function App() {
  const [count, setCount] = useState(0);
  return (
    <main>
      <h1>{{title}}</h1>
      <button type="button" onClick={() => setCount(nextCount)}>
        Clicked {count} times
      </button>
    </main>
  );
}
