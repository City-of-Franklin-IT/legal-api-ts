import { Request, Response, NextFunction } from 'express';

export default (req: Request, res: Response, next: NextFunction) => {
  const sanitizeValue = (value: any): any => {
    if (typeof value === 'string') {
      return value.trim().replace(/</g, "&lt;").replace(/>/g, "&gt;");
    } else if (Array.isArray(value)) {
      return value.map(item => sanitizeValue(item));
    } else if (typeof value === 'object' && value !== null) {
      const sanitized: any = {};
      for (const key in value) {
        if (value.hasOwnProperty(key)) {
          sanitized[key] = sanitizeValue(value[key]);
        }
      }
      return sanitized;
    }
    return value;
  };

  // The one exception: the defendant's email HTML on the notification route. It is never stored or shown in a browser, it is only
  // sent to the address saved on the request, and staff alone can post it; escaping its < and > would send the tags as plain text.
  const rawEmailHtml = /\/request\/[^/]+\/notification$/.test(req.path) && typeof req.body?.email?.html === 'string' ? req.body.email.html : undefined

  if (req.body) {
    req.body = sanitizeValue(req.body);
  }

  if (rawEmailHtml !== undefined && req.body?.email) {
    req.body.email.html = rawEmailHtml;
  }

  next();
};