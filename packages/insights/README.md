# @onenomad/insights

Speed Insights for apps deployed with Basecamp. No dependencies, no cookies, no third party: the page loads a script from your own server and sends its Core Web Vitals back to it.

1. Turn it on for the app: `camp insights on`.
2. Add the tag. In Next.js, once in the root layout:

```tsx
import { SpeedInsights } from "@onenomad/insights/react";

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        {children}
        <SpeedInsights />
      </body>
    </html>
  );
}
```

Any other page: `<script defer src="/_basecamp/insights/script.js"></script>` (`scriptTag()` returns it). React is only needed for the component.

See the numbers with `camp insights`, in the dashboard, or from an agent. Full guide: `docs/guides/speed-insights.md` in the Basecamp repository.
