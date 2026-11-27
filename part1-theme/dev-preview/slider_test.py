import asyncio, json
from playwright.async_api import async_playwright
U='http://localhost:8765/index.html'
async def state(pg, sid):
    return await pg.evaluate("""(sid)=>{const s=document.querySelector('#shopify-section-'+sid+' mcl-slider');const t=s.querySelector('.mcl__track');
      const p=s.querySelector('[data-direction=prev]'), n=s.querySelector('[data-direction=next]');
      return {overflowing:s.hasAttribute('data-overflowing'), prev:p?p.disabled:null, next:n?n.disabled:null, x:Math.round(t.scrollLeft), max:t.scrollWidth-t.clientWidth,
              controlsVisible: p? getComputedStyle(p.parentElement).display!=='none':null}}""", sid)
async def main():
    async with async_playwright() as p:
        br = await p.chromium.launch(executable_path='/usr/bin/google-chrome', args=['--no-sandbox'])
        errs=[]
        # Desktop
        pg = await br.new_page(viewport={'width':1280,'height':900}); pg.on('pageerror', lambda e: errs.append(str(e)))
        await pg.goto(U); await pg.wait_for_timeout(500)
        print('desktop p1 initial', await state(pg,'p1'))
        print('desktop p2 (3 items, 4 per row)', await state(pg,'p2'))
        await pg.click('#shopify-section-p1 [data-direction=next]'); await pg.wait_for_timeout(900)
        print('p1 after next', await state(pg,'p1'), '| c1 untouched', await state(pg,'c1'))
        # Keyboard: focus prev with Tab order and press Enter
        await pg.focus('#shopify-section-p1 [data-direction=prev]'); await pg.keyboard.press('Enter'); await pg.wait_for_timeout(900)
        print('p1 after keyboard prev', await state(pg,'p1'))
        # focus on track + ArrowRight scroll natively
        await pg.focus('#shopify-section-a1 .mcl__track'); 
        for _ in range(6): await pg.keyboard.press('ArrowRight')
        await pg.wait_for_timeout(800); print('a1 after ArrowRight on track', await state(pg,'a1'))
        cards = await pg.evaluate("[...document.querySelectorAll('#shopify-section-p1 .mcl__item')].slice(0,5).map(e=>Math.round(e.getBoundingClientRect().width))")
        print('p1 card widths', cards)
        g = await pg.evaluate("(()=>{const t=document.querySelector('#shopify-section-g1 .mcl__track');return {cols:getComputedStyle(t).gridTemplateColumns, overflowX:getComputedStyle(t).overflowX, tabindex:t.getAttribute('tabindex')}})()")
        print('g1 grid (slider off)', g)
        await pg.screenshot(path='/home/claude/themecheck/desktop.png', full_page=True)
        # Mobile
        m = await br.new_page(viewport={'width':375,'height':800}, is_mobile=True, has_touch=True); m.on('pageerror', lambda e: errs.append(str(e)))
        await m.goto(U); await m.wait_for_timeout(500)
        ov = await m.evaluate("({doc: document.documentElement.scrollWidth, vw: window.innerWidth})")
        print('mobile page width', ov)
        wm = await m.evaluate("[...document.querySelectorAll('#shopify-section-p1 .mcl__item')].slice(0,2).map(e=>Math.round(e.getBoundingClientRect().width))")
        print('mobile p1 card widths (1.5 per view)', wm, await state(m,'p1'))
        await m.screenshot(path='/home/claude/themecheck/mobile.png', full_page=False)
        # Tablet
        t = await br.new_page(viewport={'width':820,'height':900}); await t.goto(U); await t.wait_for_timeout(400)
        print('tablet p1 widths', await t.evaluate("[...document.querySelectorAll('#shopify-section-p1 .mcl__item')].slice(0,3).map(e=>Math.round(e.getBoundingClientRect().width))"), 'doc', await t.evaluate("document.documentElement.scrollWidth"))
        # Theme editor: section re-render must not duplicate handlers
        n = await pg.evaluate("""async ()=>{const sec=document.querySelector('#shopify-section-p1');const html=sec.innerHTML;
            for(let i=0;i<3;i++){sec.innerHTML=html;} await new Promise(r=>setTimeout(r,300));
            const t=sec.querySelector('.mcl__track'); t.scrollLeft=0; await new Promise(r=>setTimeout(r,300));
            const before=t.scrollLeft; sec.querySelector('[data-direction=next]').click(); await new Promise(r=>setTimeout(r,900));
            const step=sec.querySelector('.mcl__item').getBoundingClientRect().width+16; return {moved:Math.round(t.scrollLeft-before), expectedOnePage: Math.round(step*4)}}""")
        print('after 3 re-renders, one click moves', n)
        print('JS errors:', errs)
        await br.close()
asyncio.run(main())
