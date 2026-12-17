import { ArrowLeft,ExternalLink,Sparkles } from "lucide-react";
import { requireChatGPTUser } from "../chatgpt-auth";
import { CATALOG } from "../../lib/observatory/domain.ts";

export const dynamic="force-dynamic";
export const runtime="nodejs";
export const metadata={title:"Photo credits — Seestar Share",referrer:"no-referrer" as const};

export default async function PhotoCredits() {
  await requireChatGPTUser("/credits");
  return <main className="credits-page">
    <header className="credits-header">
      <a className="brand" href="/" aria-label="Seestar Share home"><span className="brand-mark"><Sparkles size={23} strokeWidth={1.4}/></span><span>seestar<span className="brand-divider">/</span><span className="brand-share">share</span></span></a>
      <a className="credits-back" href="/"><ArrowLeft size={14}/>Back to observatory</a>
    </header>
    <p className="eyebrow">THE PHOTOGRAPHERS BEHIND THE SKY</p>
    <h1>Photo credits</h1>
    <p className="credits-intro">“Taken by Seestar” photos were captured by other observers with Seestar telescopes, with different exposure times and processing. Thumbnails may be cropped; shared wide fields show the full frame and can include several catalog objects. Each photograph retains its original license. Live observations and this telescope’s saved captures appear separately in the observatory and gallery.</p>
    <ul className="credits-list">{CATALOG.map(target=>{
      const image=target.referenceImage;
      return image ? <li key={target.id} className="credits-entry panel">
        <h2><span>{target.catalog}</span>{target.name}</h2>
        <dl>
          <div><dt>Photographer</dt><dd>{image.author}</dd></div>
          <div><dt>Telescope</dt><dd>{image.telescope}</dd></div>
          {image.fieldDescription && <div><dt>Field of view</dt><dd>{image.fieldDescription}</dd></div>}
          <div><dt>License</dt><dd><a href={image.licenseUrl} target="_blank" rel="noopener noreferrer">{image.license}<ExternalLink size={12}/></a></dd></div>
        </dl>
        <a href={image.sourceUrl} target="_blank" rel="noopener noreferrer">Original photograph<ExternalLink size={12}/></a>
      </li> : null;
    })}</ul>
    <section id="catalog" className="panel credits-entry">
      <h2>Sky catalog and planet positions</h2>
      <p>The expanded deep-sky catalog is adapted from OpenNGC by Mattia Verga and the OpenNGC contributors, pinned to revision be3cd6c5498806a2fbb2f7e0452ef802dbb02be0. We include catalog galaxies, nebulae and clusters that can reach the 30° observing horizon at Starfront, normalize identifiers and aliases, and retain the original six target entries. Coordinates, magnitudes and angular sizes describe catalog objects, not telescope detections.</p>
      <p><a href="https://github.com/mattiaverga/OpenNGC" target="_blank" rel="noopener noreferrer">OpenNGC source<ExternalLink size={12}/></a>{" · "}<a href="https://creativecommons.org/licenses/by-sa/4.0/" target="_blank" rel="noopener noreferrer">Catalog data: CC BY-SA 4.0<ExternalLink size={12}/></a></p>
      <p>Planet positions are calculated for the telescope site and current time with Astronomy Engine 2.1.19 by Don Cross, under the MIT license. Planetary capture requires a different observing mode and is unavailable in this shared finite deep-sky workflow.</p>
      <p><a href="https://github.com/cosinekitty/astronomy" target="_blank" rel="noopener noreferrer">Astronomy Engine source and license<ExternalLink size={12}/></a></p>
    </section>
  </main>;
}
