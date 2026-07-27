// Copyright (C) 2026 the sluice authors.
// SPDX-License-Identifier: GPL-3.0-or-later
import { render } from 'preact';
import { App } from './App';
import '../popup/style.css';

const root = document.getElementById('app');
if (!root) throw new Error('options root element #app is missing');

render(<App />, root);
