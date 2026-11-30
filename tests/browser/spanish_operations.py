"""Select a staff member's language, create a recurring job and use its invoicing screens."""
import os
from uuid import uuid4
from playwright.sync_api import expect, sync_playwright

origin=os.environ['FSM_WEB_ORIGIN']
expect.set_options(timeout=50000)
with sync_playwright() as engine:
    browser=engine.chromium.launch(executable_path=os.environ.get('FSM_CHROMIUM'))
    page=browser.new_page(viewport={'width':1330,'height':920},locale='en-US')
    errors=[]
    page.on('pageerror',lambda error:errors.append(str(error)))
    page.goto(origin+'/login',wait_until='domcontentloaded')
    page.get_by_label('Workspace ID').fill(os.environ['FSM_TEST_TENANT'])
    page.get_by_label('Email',exact=True).fill(os.environ['FSM_TEST_EMAIL'])
    page.get_by_label('Password',exact=True).fill(os.environ['FSM_TEST_PASSWORD'])
    page.get_by_role('button',name='Sign in',exact=True).click()
    page.wait_for_url('**/clients')
    page.goto(origin+'/settings/language')
    page.get_by_label('Language for your account').select_option('es')
    page.get_by_role('button',name='Save language').click()
    expect(page.locator('html')).to_have_attribute('lang','es')
    page.goto(origin+'/jobs/new')
    title='Check English boiler '+uuid4().hex[:6]
    page.get_by_label('Título del trabajo').fill(title)
    page.get_by_label('Buscar cliente').fill('Avery Morgan')
    page.get_by_label('Cliente',exact=True).select_option(label='Avery Morgan')
    expect(page.get_by_label('Propiedad del servicio').locator('option')).not_to_have_count(1)
    page.get_by_label('Clase de trabajo').select_option(label='Recurrente')
    page.get_by_label('Instrucciones internas').fill('Use the side gate.')
    page.get_by_role('button',name='Crear trabajo').click()
    expect(page.get_by_role('heading',name=title)).to_be_visible()
    expect(page.get_by_label('Instrucciones internas')).to_have_value('Use the side gate.')
    page.get_by_role('link',name='Calendario',exact=True).last.click()
    expect(page.get_by_role('heading',name='Visitas recurrentes')).to_be_visible()
    expect(page.locator('select[name="freq"]').get_by_role('option',name='Semanal',exact=True)).to_have_text('Semanal')
    page.goto(origin+'/billing')
    page.get_by_role('button',name='Facturación por etapas').click()
    expect(page.get_by_role('heading',name='Cuotas del proyecto')).to_be_visible()
    page.goto(origin+'/settings/imports/invoices')
    expect(page.get_by_label('CSV de facturas')).to_be_visible()
    expect(page.get_by_role('button',name='Importar facturas')).to_be_visible()
    page.reload()
    expect(page.get_by_label('CSV de facturas')).to_be_visible()
    page.goto(origin+'/settings/language')
    page.get_by_label('Idioma de tu cuenta').select_option('en')
    page.get_by_role('button',name='Guardar idioma').click()
    expect(page.locator('html')).to_have_attribute('lang','en')
    assert not errors,errors
    browser.close()
print('Verified Spanish member setting, preserved English customer and job content, recurring-visit controls, progress billing and invoice import in Chromium.')
