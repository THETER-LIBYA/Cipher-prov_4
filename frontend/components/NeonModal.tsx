'use client';

import React, { useEffect } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { X } from 'lucide-react';

export type NeonModalTone = 'cyan' | 'green' | 'red' | 'gold' | 'purple';

interface NeonModalProps {
  open: boolean;
  onClose: () => void;
  title: React.ReactNode;
  subtitle?: React.ReactNode;
  icon?: React.ReactNode;
  tone?: NeonModalTone;
  maxWidth?: number;
  dir?: 'rtl' | 'ltr';
  children: React.ReactNode;
  footer?: React.ReactNode;
  disableBackdropClose?: boolean;
}

export default function NeonModal({
  open,
  onClose,
  title,
  subtitle,
  icon,
  tone = 'cyan',
  maxWidth = 520,
  dir = 'ltr',
  children,
  footer,
  disableBackdropClose = false,
}: NeonModalProps) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !disableBackdropClose) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose, disableBackdropClose]);

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          className="cx-modal-backdrop"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.16 }}
          onClick={() => {
            if (!disableBackdropClose) onClose();
          }}
          role="dialog"
          aria-modal="true"
        >
          <motion.div
            dir={dir}
            className={`cx-modal-panel cx-modal-${tone}`}
            style={{ maxWidth }}
            initial={{ opacity: 0, y: 24, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 20, scale: 0.98 }}
            transition={{ duration: 0.18, ease: 'easeOut' }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="cx-modal-header">
              <div className="row" style={{ gap: 10, minWidth: 0 }}>
                {icon && <div className={`cx-modal-icon cx-modal-icon-${tone}`}>{icon}</div>}
                <div style={{ minWidth: 0 }}>
                  <div className="cx-modal-title">{title}</div>
                  {subtitle && <div className="cx-modal-subtitle">{subtitle}</div>}
                </div>
              </div>
              <button
                type="button"
                className="cx-icon-btn"
                onClick={onClose}
                aria-label="Close"
                style={{ flexShrink: 0 }}
              >
                <X size={17} />
              </button>
            </div>

            <div className="cx-modal-body">{children}</div>

            {footer && <div className="cx-modal-footer">{footer}</div>}
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
