"""Read staff-only fixture data with the signed-in browser's cookie and origin policy."""
import base64

def staff_graph(page, query, variables=None):
    status, body = page.evaluate("""async payload => {
        const r = await fetch('/api/staff/graphql', {
            method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify(payload)
        });
        return [r.status, await r.json()];
    }""", {"query": query, "variables": variables or {}})
    assert status == 200 and not body.get('errors'), (status, body.get('errors') or body.get('error'))
    return body['data']

def staff_bytes(page, path):
    status, content = page.evaluate("""async path => {
        const url = new URL(path, location.origin);
        if (url.origin !== location.origin) throw new Error('Expected same-origin staff download');
        const response = await fetch(url);
        if (!response.ok) return [response.status, ''];
        const blob = await response.blob();
        const base64 = await new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result.split(',')[1]);
            reader.onerror = () => reject(reader.error);
            reader.readAsDataURL(blob);
        });
        return [response.status, base64];
    }""", path)
    assert status == 200, (path, status)
    return base64.b64decode(content)
