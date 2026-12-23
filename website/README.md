# First review feedback

After a visitor chooses a result on `/docs/first-review/`, the page requests a matching tip from `/first-review/`.
The request omits cookies and the referring URL. The CLI and skill send no feedback.
Cloudflare sees normal request metadata, including the connecting IP address.

Use the following Cloudflare SQL query for the site's zone over a fixed date range.
The homepage and license lookup rows show traffic volume. The tip rows show voluntary responses.

```sql
SELECT clientRequestHttpHost, clientRequestPath, SUM(sampleInterval) AS requests
FROM events.httpRequests
WHERE edgeResponseStatus = 200
  AND (
    (clientRequestHttpHost = 'pulld.dev' AND clientRequestPath IN (
      '/', '/first-review/reviewed.txt', '/first-review/preview.txt', '/first-review/blocked.txt'
    ))
    OR (clientRequestHttpHost = 'relay.pulld.dev' AND clientRequestPath = '/license/checkout')
  )
GROUP BY clientRequestHttpHost, clientRequestPath
```

Counts are estimates. Crawlers, retries and repeat visits can inflate them.
A license lookup occurs when the pricing section becomes visible.
Use paid Checkout Sessions for the live Payment Link to count purchases.
Report npm downloads separately. A download can come from CI, and cached installs may skip it.
These signals cannot identify individual users or measure the fraction of installs that become purchases.
