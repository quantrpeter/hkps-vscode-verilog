module ifdef_demo (
  input a,
  output y
);
`ifdef SYNTHESIS
  assign y = a;
`else
  assign y = 1'b0;
`endif
endmodule
