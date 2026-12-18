"""Ежедневная синхронизация магазина с 1С (OData).

Обновляет в products.xlsx цену продажи (колонка K) и остаток (колонка N) по артикулу.
Товары, которых нет в магазине, но которые есть на складе в 1С, складываются на лист
«Новые из 1С»: магазин их не показывает, пока их не разложат по разделам.

Адрес и доступ к 1С берутся из переменных окружения (GitHub Secrets):
  ONEC_URL       адрес OData, например https://server/base/odata/standard.odata
  ONEC_USER      пользователь 1С (только чтение)
  ONEC_PASSWORD  его пароль
Закупочные цены никуда не пишутся: берётся только вид цен из config.json.
"""
import json, os, re, sys, base64, urllib.request, urllib.parse
from pathlib import Path
import openpyxl

ROOT = Path(__file__).resolve().parent.parent
CFG = json.loads((ROOT / 'sync1c' / 'config.json').read_text(encoding='utf-8'))
XLSX = ROOT / 'products.xlsx'
NEW_SHEET = 'Новые из 1С'

def log(*a):
    print(*a, flush=True)

def summary(text):
    p = os.environ.get('GITHUB_STEP_SUMMARY')
    if p:
        with open(p, 'a', encoding='utf-8') as f: f.write(text + '\n')
    log(text)

def odata(entity, params=None):
    base = os.environ['ONEC_URL'].rstrip('/')
    q = {'$format': 'json'}
    q.update(params or {})
    url = f"{base}/{urllib.parse.quote(entity, safe='/()=,')}?{urllib.parse.urlencode(q, safe='$,=/ ')}".replace(' ', '%20')
    req = urllib.request.Request(url)
    tok = base64.b64encode(f"{os.environ['ONEC_USER']}:{os.environ['ONEC_PASSWORD']}".encode()).decode()
    req.add_header('Authorization', 'Basic ' + tok)
    req.add_header('Accept', 'application/json')
    with urllib.request.urlopen(req, timeout=180) as r:
        return json.loads(r.read().decode('utf-8'))['value']

def norm_sku(s):
    return re.sub(r'[\s\-_./]', '', str(s or '')).upper()

def norm_name(s):
    return re.sub(r'\s+', ' ', str(s or '').replace('İ', 'I').replace('ı', 'i')).strip().lower()

def num(v):
    try: return float(str(v).replace(',', '.'))
    except (TypeError, ValueError): return None

def main():
    for k in ('ONEC_URL', 'ONEC_USER', 'ONEC_PASSWORD'):
        if not os.environ.get(k):
            summary(f'⏸ Синхронизация пропущена: не задан секрет {k}.')
            return 0

    items = odata(CFG['nomenclature'], {'$select': f"Ref_Key,{CFG['sku_field']},{CFG['name_field']},IsFolder,DeletionMark"})
    items = [x for x in items if not x.get('IsFolder') and not x.get('DeletionMark')]
    by_key = {x['Ref_Key']: x for x in items}
    log('Номенклатура:', len(items))

    prices = {}
    if CFG['update_prices']:
        flt = {}
        if not CFG.get('price_type_key'):
            # Вид цены ищем по названию. Без него цены не обновляем: иначе в магазин могут попасть закупочные цены.
            try:
                kinds = odata(CFG.get('price_types_catalog', 'Catalog_ВидыЦен'), {'$select': 'Ref_Key,Description,DeletionMark'})
            except Exception as e:
                kinds = []; log('Виды цен не прочитаны:', e)
            want = norm_name(CFG.get('price_type_name'))
            hit = [k for k in kinds if norm_name(k.get('Description')) == want and not k.get('DeletionMark')]
            if hit:
                CFG['price_type_key'] = hit[0]['Ref_Key']
            elif len(kinds) != 1:
                summary('⚠️ Цены не обновлены: не найден вид цен «' + str(CFG.get('price_type_name')) + '». Есть: ' + ', '.join(str(k.get('Description')) for k in kinds) + '. Впишите нужный в sync1c/config.json → price_type_name.')
                CFG['update_prices'] = False
    if CFG['update_prices']:
        if CFG.get('price_type_key'):
            flt['$filter'] = f"{CFG['price_type_field']} eq guid'{CFG['price_type_key']}'"
        for r in odata(CFG['price_entity'], flt):
            v = num(r.get(CFG['price_value_field']))
            if v and v > 0: prices[r[CFG['price_item_field']]] = round(v, 2)
        log('Цены:', len(prices))

    stock = {}
    if CFG['update_stock']:
        wh = set(CFG.get('warehouse_keys') or [])
        rows, cands = None, CFG.get('stock_candidates') or [[CFG['stock_entity'], CFG['stock_value_field'], CFG['stock_warehouse_field']]]
        for ent, vf, wf in cands:
            try:
                rows = odata(ent); CFG['stock_value_field'], CFG['stock_warehouse_field'] = vf, wf; log('Остатки из', ent); break
            except urllib.error.HTTPError as e:
                log('Нет регистра', ent, e.code)
        if rows is None: raise SystemExit('Не найден регистр остатков в 1С (проверьте, что он опубликован в OData)')
        for r in rows:
            if wh and r.get(CFG['stock_warehouse_field']) not in wh: continue
            k = r[CFG['stock_item_field']]
            stock[k] = stock.get(k, 0) + (num(r.get(CFG['stock_value_field'])) or 0)
        log('Остатки:', len(stock))

    by_sku, by_name = {}, {}
    for k, x in by_key.items():
        s = norm_sku(x.get(CFG['sku_field']))
        if s: by_sku.setdefault(s, k)
        n = norm_name(x.get(CFG['name_field']))
        if n: by_name.setdefault(n, k)

    wb = openpyxl.load_workbook(XLSX)
    ws = wb['Товары'] if 'Товары' in wb.sheetnames else wb.worksheets[0]
    shop, used, matched, ch_price, ch_stock = set(), set(), 0, 0, 0
    for row in range(2, ws.max_row + 1):
        sku = ws.cell(row, 1).value
        if not sku: continue
        # 1) по артикулу; 2) по артикулу без суффикса -2; 3) по названию из 1С (колонка Q)
        key = by_sku.get(norm_sku(sku)) or by_sku.get(norm_sku(re.sub(r'-\d+$', '', str(sku))))
        if not key or key in used:
            key = by_name.get(norm_name(ws.cell(row, 17).value))
        if not key or key in used: continue
        used.add(key); matched += 1
        if CFG['update_prices'] and key in prices and num(ws.cell(row, 11).value) != prices[key]:
            ws.cell(row, 11).value = prices[key]; ch_price += 1
        if CFG['update_stock']:
            q = int(round(stock.get(key, 0)))
            if num(ws.cell(row, 14).value) != q:
                ws.cell(row, 14).value = q; ch_stock += 1

    total = sum(1 for r in range(2, ws.max_row + 1) if ws.cell(r, 1).value)
    if total and matched / total < CFG.get('min_match_share', 0.5):
        summary(f'⛔ Остановлено: в 1С найдено только {matched} из {total} товаров магазина. Проверьте поле артикула в config.json. Файл не изменён.')
        return 1

    new_count = 0
    if CFG['collect_new_items']:
        if NEW_SHEET in wb.sheetnames:
            ns = wb[NEW_SHEET]
        else:
            ns = wb.create_sheet(NEW_SHEET)
            for c, h in enumerate(['Артикул', 'Название в 1С', 'Цена, AZN', 'Остаток, шт'], 1): ns.cell(1, c).value = h
        listed = {(norm_sku(ns.cell(r, 1).value) or norm_name(ns.cell(r, 2).value)): r for r in range(2, ns.max_row + 1) if ns.cell(r, 1).value or ns.cell(r, 2).value}
        for key, x0 in by_key.items():
            if key in used: continue
            s = norm_sku(x0.get(CFG['sku_field'])) or norm_name(x0.get(CFG['name_field']))
            if not s: continue
            q = int(round(stock.get(key, 0)))
            if q <= 0 and s not in listed: continue
            x = by_key[key]
            vals = [x.get(CFG['sku_field']), x.get(CFG['name_field']), prices.get(key), q]
            if s in listed:
                for c, v in enumerate(vals, 1): ns.cell(listed[s], c).value = v
            else:
                ns.append(vals); new_count += 1

    wb.save(XLSX)
    summary(f'✅ Синхронизация с 1С: совпало {matched} из {total} товаров, цен изменено {ch_price}, остатков изменено {ch_stock}, новых позиций на листе «{NEW_SHEET}»: {new_count}.')
    return 0

if __name__ == '__main__':
    sys.exit(main())
