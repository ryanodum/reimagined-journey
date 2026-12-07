from playwright.sync_api import CDPSession, Page


def reload_offline(page: Page, network: CDPSession):
    # The context still blocks network traffic, but Chromium resets navigator.onLine
    # for the new document. Apply the offline signal before the app restores its cache.
    page.reload(wait_until='commit')
    network.send('Network.overrideNetworkState', {
        'offline': True, 'latency': 0, 'downloadThroughput': -1, 'uploadThroughput': -1,
    })
    page.wait_for_function('!navigator.onLine')
