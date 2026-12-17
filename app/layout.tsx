import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Seestar Share — Your shared observatory",
  description: "Observe together. A shared control room for a Seestar telescope at Starfront Observatory.",
  icons: {
    icon: "/favicon.svg",
    shortcut: "/favicon.svg",
  },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en">
      <body className="antialiased">{children}</body>
    </html>
  );
}
