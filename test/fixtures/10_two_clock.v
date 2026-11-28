module two_clock (
  input  clk_a,
  input  clk_b,
  input  d,
  output reg q_b
);
  reg q_a;
  always @(posedge clk_a) begin
    q_a <= d;
  end
  always @(posedge clk_b) begin
    q_b <= q_a;
  end
endmodule
