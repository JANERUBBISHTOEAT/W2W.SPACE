import { data, Link } from "react-router";

export const loader = () => data(null, { status: 404 });

export default function NotFound() {
  return (
    <section className="deleted-share">
      <h1>Page not found</h1>
      <Link to="/">Return home</Link>
    </section>
  );
}
