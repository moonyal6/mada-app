"use client";

import { Icon } from "@/components/icons";

export function PrintButton() {
  // Waits for the clinic's logo, for at most 3 seconds.
  const print = async () => {
    const img = document.querySelector<HTMLImageElement>(".rp img.clinic-logo");
    if (img && !img.complete) {
      let timer: number | undefined;
      await Promise.race([
        img.decode().catch(() => {}),
        new Promise<void>((done) => {
          timer = window.setTimeout(done, 3000);
        }),
      ]);
      window.clearTimeout(timer);
      if (!img.isConnected) return; // the page was left
    }
    window.print();
  };

  return (
    <button type="button" className="btn btn-primary" onClick={print}>
      <Icon name="print" /> طباعة / حفظ PDF
    </button>
  );
}
