import { useEffect, useLayoutEffect } from 'react';

interface SavedScrollState {
  scrollX: number;
  scrollY: number;
  htmlOverflow: string;
  htmlOverscrollBehavior: string;
  bodyOverflow: string;
  bodyPosition: string;
  bodyTop: string;
  bodyLeft: string;
  bodyRight: string;
  bodyWidth: string;
  bodyOverscrollBehavior: string;
}

let activeLockCount = 0;
let savedState: SavedScrollState | null = null;

function lockDocumentScroll(): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  activeLockCount += 1;
  if (activeLockCount > 1) return;

  const html = document.documentElement;
  const body = document.body;
  const scrollX = window.scrollX || window.pageXOffset || 0;
  const scrollY = window.scrollY || window.pageYOffset || 0;

  savedState = {
    scrollX,
    scrollY,
    htmlOverflow: html.style.overflow,
    htmlOverscrollBehavior: html.style.overscrollBehavior,
    bodyOverflow: body.style.overflow,
    bodyPosition: body.style.position,
    bodyTop: body.style.top,
    bodyLeft: body.style.left,
    bodyRight: body.style.right,
    bodyWidth: body.style.width,
    bodyOverscrollBehavior: body.style.overscrollBehavior,
  };

  html.style.overflow = 'hidden';
  html.style.overscrollBehavior = 'none';

  body.style.overflow = 'hidden';
  body.style.position = 'fixed';
  body.style.top = `-${scrollY}px`;
  body.style.left = '0';
  body.style.right = '0';
  body.style.width = '100%';
  body.style.overscrollBehavior = 'none';
}

function unlockDocumentScroll(): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  if (activeLockCount <= 0) return;
  activeLockCount -= 1;
  if (activeLockCount > 0) return;

  const prev = savedState;
  savedState = null;

  const html = document.documentElement;
  const body = document.body;

  if (prev) {
    html.style.overflow = prev.htmlOverflow;
    html.style.overscrollBehavior = prev.htmlOverscrollBehavior;

    body.style.overflow = prev.bodyOverflow;
    body.style.position = prev.bodyPosition;
    body.style.top = prev.bodyTop;
    body.style.left = prev.bodyLeft;
    body.style.right = prev.bodyRight;
    body.style.width = prev.bodyWidth;
    body.style.overscrollBehavior = prev.bodyOverscrollBehavior;

    // Temporarily override html { scroll-behavior: smooth } so scroll restoration is instant
    const prevScrollBehavior = html.style.scrollBehavior;
    html.style.scrollBehavior = 'auto';
    window.scrollTo(prev.scrollX, prev.scrollY);
    html.style.scrollBehavior = prevScrollBehavior;
  } else {
    html.style.overflow = '';
    html.style.overscrollBehavior = '';
    body.style.overflow = '';
    body.style.position = '';
    body.style.top = '';
    body.style.left = '';
    body.style.right = '';
    body.style.width = '';
    body.style.overscrollBehavior = '';
  }
}

const useIsoLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

export function useModalScrollLock(locked: boolean = true): void {
  useIsoLayoutEffect(() => {
    if (!locked) return;
    lockDocumentScroll();
    return () => {
      unlockDocumentScroll();
    };
  }, [locked]);
}
