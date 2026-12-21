import "../globals.css";
import { Head } from "veryfront/head";

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}): React.ReactNode {
  // The tab title comes from the resolved agent, in `app/page.tsx`.
  return (
    <>
      <Head>
        <link rel="icon" href="/favicon.svg" type="image/svg+xml" />
      </Head>
      {children}
    </>
  );
}
