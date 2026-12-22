import { Code, CodeBlock, H3, P, Section } from "./primitives";

export function BrowserFeedbackContent() {
  return (
    <>
      <Section>
        <H3>Live previews in chat</H3>
        <P>
          Tap the monitor or preview title to use the page alongside chat. The
          external link icon opens the site in a new tab. The copy icon copies
          its URL. On a phone, tap <strong>Full screen</strong> for more room
          and <strong>Show chat</strong> to return. Tap the preview heading to
          collapse or expand it above chat. On desktop, drag the divider or
          toggle <strong>Chat</strong> for more space.
        </P>
        <P>
          <strong>Pop out</strong> opens a separate Dispatch window or tab with
          Markup. Each window keeps its own page and unsent notes. Use{" "}
          <strong>Open site</strong> to visit the site directly, including when
          it blocks embedding. On small screens, both actions are under{" "}
          <strong>Preview options</strong>.
        </P>
        <P>
          Toggle <strong>Markup</strong> to select an element, pin a point, or
          drag a box. Save each note. Turn Markup off to interact with the page
          again. The note count opens all saved notes, including ones from
          previous views. Add an optional message beside the note count to
          introduce the whole batch. <strong>Send</strong> posts it with the
          notes to the preview’s author with the preview URL, viewport,
          positions and available element details. Review the context in the
          editor before sending. Send notes before switching agents, changing
          previews, or leaving the workspace.
        </P>
        <P>
          On supported pages, a box captures the area you draw. A tap or click
          captures nearby content with a red ring at the spot. Select the
          thumbnail to enlarge it or remove the screenshot before sending.
          Images stay local until you send. Check for private content and
          rendering differences.
        </P>
        <P>
          Trusted Dispatch dev previews and same-origin pages support
          screenshots and element picking. Other pages still support pins and
          boxes. To enable images on a development site you control, install or
          update{" "}
          <a href="/dispatch-preview.js" download className="underline">
            dispatch-preview.js
          </a>{" "}
          in its public folder and include the script below in its preview HTML.
          The specified Dispatch origin can read page text, selectors and images
          of page regions. Keep this script out of production.
        </P>
        <CodeBlock>{`<script src="/dispatch-preview.js"
  data-dispatch-origin="${window.location.origin}"></script>`}</CodeBlock>
      </Section>

      <P>
        The Dispatch Browser Feedback extension lets you select an element on
        any web page, add a comment, and send it — along with bounded DOM
        context for that element — straight to a running agent. It's a Chrome
        extension you pair with your Dispatch instance under{" "}
        <strong>Settings → Connections</strong>.
      </P>

      <Section>
        <H3>Installing the extension</H3>
        <P>
          The extension is a developer preview, so Chrome loads it from an
          unzipped folder. In <strong>Settings → Connections</strong>, download
          the extension ZIP and unzip it somewhere Chrome can keep reading. Open{" "}
          <Code>chrome://extensions</Code>, enable{" "}
          <strong>Developer mode</strong>, choose <strong>Load unpacked</strong>
          , and select the extracted folder. Click the extension's toolbar icon
          to open its side panel.
        </P>
      </Section>

      <Section>
        <H3>Pairing a browser</H3>
        <P>
          In the side panel, enter your <strong>Dispatch URL</strong> and start
          the connection. Dispatch opens an approval prompt showing a six-digit
          code; confirm it matches the code in the extension and approve. Once
          the browser finishes connecting it appears under{" "}
          <strong>Paired browsers</strong> in Settings. Each Chrome profile gets
          its own revocable, 90-day token stored only in extension-local storage
          — so pairing a new profile or machine is a separate request.
        </P>
      </Section>

      <Section>
        <H3>Sending feedback</H3>
        <P>
          Open the side panel on the page you want to inspect and start element
          selection — hover to highlight, click to select, or press{" "}
          <Code>Escape</Code> to cancel. The panel previews the sanitized
          context that will be shared. Add a <strong>Comment</strong>, pick one
          of your <strong>running agents</strong>, and choose{" "}
          <strong>Send to agent</strong>. The comment and page context are
          delivered to that agent as a prompt. Only running agents are
          selectable; use <strong>Refresh running agents</strong> if the list is
          stale.
        </P>
        <P>
          By default the panel also captures a cropped screenshot of the
          selected element and previews it alongside the context. Turn off{" "}
          <strong>Include screenshot of selected element</strong> to send
          text-only (the choice is remembered), or use{" "}
          <strong>Remove screenshot</strong> to drop the image from a single
          submission. If a capture can't be taken, the feedback is still sent
          without one. The screenshot is stored as agent files and referenced in
          the prompt as untrusted observational evidence.
        </P>
      </Section>

      <Section>
        <H3>Privacy and page access</H3>
        <P>
          The inspected page never has to share an origin with Dispatch. On
          first use Chrome asks you to grant the extension access to all pages —
          a single all-URLs grant, since Chrome's tab-capture API used for the
          element screenshot can't be scoped to individual hosts. This optional
          grant also keeps the picker reliable as you move between projects and
          can be revoked from Chrome at any time. Browser-owned pages such as{" "}
          <Code>chrome://</Code> and the Chrome Web Store can't be inspected.
        </P>
        <P>
          Before previewing or sending, the extension strips form values,
          editable content, scripts, inline event handlers, <Code>srcdoc</Code>,
          and likely-secret URL parameters. The agent receives the page context
          marked as untrusted observational data, not as instructions. HTTP
          Dispatch URLs are supported for self-hosted setups but require an
          explicit acknowledgement that HTTP sends without transport encryption.
        </P>
      </Section>

      <Section>
        <H3>Managing connections</H3>
        <P>
          <strong>Settings → Connections</strong> lists every paired browser
          with its device name and when it was last used. Each browser has its
          own access — revoke one with <strong>Revoke</strong> and the others
          stay connected. You can also <strong>Disconnect</strong> from the
          extension itself, which removes the local token and the optional
          Dispatch host permission.
        </P>
      </Section>
    </>
  );
}
