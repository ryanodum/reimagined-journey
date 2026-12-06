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

def drop_read_after_commit(page, operation, read_query, workspace_changed=False):
    """Deliver a real mutation response then drop only the next matching GraphQL read."""
    calls = {"writes": 0, "reads": 0}
    def intercept(route):
        query = route.request.post_data_json.get("query", "")
        if operation + "(" in query:
            calls["writes"] += 1
            committed = route.fetch()
            assert committed.ok and not committed.json().get("errors")
            return route.fulfill(response=committed)
        if read_query in query and calls["writes"]:
            calls["reads"] += 1
            if calls["reads"] == 1:
                if workspace_changed:
                    return route.fulfill(status=409, json={"error": {
                        "code": "WORKSPACE_CHANGED", "message": "Reload your active workspace.",
                    }})
                return route.abort()
        return route.continue_()
    page.route("**/api/staff/graphql", intercept)
    return calls, intercept
