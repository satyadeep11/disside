import"./hoisted.GxNf1hyo.js";import"./hoisted.BM2pS3lI.js";const e=document.querySelector("[data-tor-budget]"),t=document.querySelector("[data-tor-mail]");if(e&&t){const c=(t.getAttribute("href")||"").split("?")[0];e.addEventListener("change",r=>{const o=r.target.value;e.querySelectorAll(".tor-band").forEach(n=>n.classList.toggle("is-on",!!n.querySelector("input")?.checked));const i=`Toronto project enquiry (budget ${o} CAD)`,s=`Hi Disside,

Business:
What we need:
Timeline:
Budget: ${o} CAD, prices exclude HST/applicable taxes
`;t.href=`${c}?subject=${encodeURIComponent(i)}&body=${encodeURIComponent(s)}`})}
