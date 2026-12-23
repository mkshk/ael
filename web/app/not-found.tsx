import Link from 'next/link';

export default function NotFound() {
  return (
    <div className="wrap narrow page">
      <h1>Page not found</h1>
      <p className="muted">
        There is nothing at this address. <Link href="/">Go to the home page</Link>.
      </p>
    </div>
  );
}
