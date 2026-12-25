import {afterEach,expect,it,vi} from 'vitest';
import {currentTheme,initTheme,setTheme} from './theme';
afterEach(()=>{
 localStorage.clear();
 delete document.documentElement.dataset.theme;
 vi.unstubAllGlobals();
});
it('defaults to dark, persists explicit choices and follows system changes only in system mode',()=>{
 let light=true;
 const listeners:Array<()=>void>=[];
 vi.stubGlobal('matchMedia',()=>({matches:light,addEventListener:(_:string,cb:()=>void)=>listeners.push(cb)}));
 initTheme();
 const active=()=>document.documentElement.dataset.theme;
 expect(active()).toBe('dark');
 setTheme('system');
 expect(active()).toBe('light');
 light=false;
 listeners.forEach(cb=>cb());
 expect(active()).toBe('dark');
 setTheme('light');
 listeners.forEach(cb=>cb());
 expect(active()).toBe('light');
 expect(currentTheme()).toBe('light');
});
