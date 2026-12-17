// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

import React from 'react';
import { JSONTree } from 'react-json-tree';
import { brand } from '@/lib/brandColors';

interface JSONViewerProps {
  data: any;
  collapsed?: number | boolean;
  style?: React.CSSProperties;
}

/**
 * JSON Viewer Component with expand/collapse controls
 * Uses react-json-tree for beautiful, collapsible JSON display with visible arrows
 */
export const JSONViewer: React.FC<JSONViewerProps> = ({
  data,
  collapsed = 1,
  style = {},
}) => {
  // Custom theme matching our dark UI
  const theme = {
    scheme: 'happycmdb',
    author: 'HappyCMDB',
    base00: 'transparent', // background
    base01: brand.jsonRaised, // lighter background
    base02: brand.jsonSelection, // selection background
    base03: brand.jsonComment, // comments, invisibles
    base04: brand.jsonFgDim, // dark foreground
    base05: brand.jsonFg, // default foreground
    base06: brand.jsonFgLight, // light foreground
    base07: 'white', // light background
    base08: brand.jsonVariable, // variables, XML tags, markup link text
    base09: brand.jsonNumber, // integers, boolean, constants
    base0A: brand.jsonClass, // classes, markup bold
    base0B: brand.jsonString, // strings, markup code
    base0C: brand.jsonSupport, // support, regex, escape chars
    base0D: brand.sky, // functions, methods, headings (brand sky)
    base0E: brand.jsonKeyword, // keywords, storage, selector
    base0F: brand.jsonDeprecated, // deprecated, embedded
  };

  // Determine if nodes should be collapsed
  const shouldExpandNode = typeof collapsed === 'number'
    ? (keyPath: readonly (string | number)[], data: any, level: number) => level < collapsed
    : () => !collapsed;

  return (
    <div className="json-viewer-wrapper" style={style}>
      <JSONTree
        data={data}
        theme={theme}
        invertTheme={false}
        shouldExpandNodeInitially={shouldExpandNode}
        hideRoot={true}
      />
    </div>
  );
};

export default JSONViewer;
