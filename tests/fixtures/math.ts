// The reported QP, with intact TeX delimiters, row breaks and underbrace labels.
export const qpFormula = String.raw`\[
\boxed{\begin{aligned}
\min_{\Delta q}\quad&
\underbrace{\frac{w_t}{2}|\bar J\Delta q-\bar e|^2}_{\text{reduce hand-pose errors}}
+\underbrace{\frac{\lambda}{2}|\Delta q|^2}_{\text{damp large updates}}
-\underbrace{b^\top\Delta q}_{\text{posture-quality preferences}}
+\underbrace{\frac{\gamma}{2}|C\Delta q|^2}_{\text{shared-object coupling only}}
\\[2mm]
\text{subject to}\quad& \max(q_{\min}-q,-s)\leq\Delta q
\leq\min(q_{\max}-q,s), \\
&d_i(q)+\nabla d_i(q)^\top\Delta q
\geq d_{\mathrm{safe}}+\epsilon, \qquad i\in\mathcal A(q).
\end{aligned}}
\]`;

// A standalone '=' is also a Markdown setext heading marker. Display math must
// own the whole block before Markdown can reinterpret this or the '+' line.
export const preferenceFormula = String.raw`\[
F_{\mathrm{pref}}(q)
=
w_m\log\det\!\left(J_sJ_s^\top+10^{-6}I\right)
+
w_c\,d_{\min}(q).
\]`;
